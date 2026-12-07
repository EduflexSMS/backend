const Subject = require('../models/Subject');
const User = require('../models/User');
const Student = require('../models/Student');
const Setting = require('../models/Setting');

// Helper to normalize a teacher's assigned subject list (supports legacy single-string and new array)
const normalizeTeacherSubjectsList = (user) => {
    const raw = [];
    if (Array.isArray(user?.assignedSubjects)) raw.push(...user.assignedSubjects);
    if (user?.assignedSubject) raw.push(user.assignedSubject);
    return Array.from(new Set(raw.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)));
};

const syncTeacherAssignments = async ({ targetSubjectName, oldSubjectName, teacherNames, teacherName, teacherDescription, teacherImage }) => {
    // Only modify assignments when teacherNames or teacherName was explicitly provided
    let selectedTeachers = null;
    if (Array.isArray(teacherNames)) {
        selectedTeachers = Array.from(new Set(teacherNames.map(t => (typeof t === 'string' ? t.trim() : '')).filter(Boolean)));
    } else if (teacherName !== undefined) {
        const clean = typeof teacherName === 'string' ? teacherName.trim() : '';
        selectedTeachers = clean ? [clean] : [];
    }

    if (selectedTeachers === null) return;

    const namesToRemove = Array.from(new Set([oldSubjectName, targetSubjectName].filter(Boolean)));

    // Remove ONLY this subject from teachers who used to have it but are no longer selected
    const previouslyAssignedTeachers = await User.find({
        role: 'teacher',
        $or: [
            { assignedSubject: { $in: namesToRemove } },
            { assignedSubjects: { $in: namesToRemove } }
        ]
    });

    for (const prevTeacher of previouslyAssignedTeachers) {
        if (!selectedTeachers.includes(prevTeacher.username)) {
            const remaining = normalizeTeacherSubjectsList(prevTeacher).filter(s => !namesToRemove.includes(s));
            prevTeacher.assignedSubjects = remaining;
            prevTeacher.assignedSubject = remaining[0] || '';
            await prevTeacher.save();
        }
    }

    // Add this subject to each selected teacher without dropping their other assigned subjects
    for (const tName of selectedTeachers) {
        const userExists = await User.findOne({ username: tName });
        if (!userExists) {
            await User.create({
                username: tName,
                password: 'password',
                plainPassword: 'password',
                role: 'teacher',
                assignedSubject: targetSubjectName,
                assignedSubjects: [targetSubjectName],
                description: teacherDescription || '',
                image: teacherImage || ''
            });
        } else {
            const merged = Array.from(new Set([
                ...normalizeTeacherSubjectsList(userExists).filter(s => !oldSubjectName || s !== oldSubjectName || s === targetSubjectName),
                targetSubjectName
            ]));
            userExists.assignedSubjects = merged;
            userExists.assignedSubject = merged[0] || targetSubjectName;
            if (teacherDescription !== undefined && teacherDescription !== '') {
                userExists.description = teacherDescription;
            }
            if (teacherImage !== undefined && teacherImage !== '') {
                userExists.image = teacherImage;
            }
            await userExists.save();
        }
    }
};

exports.getAllSubjects = async (req, res) => {
    try {
        const subjects = await Subject.find();
        res.json(subjects);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.createSubject = async (req, res) => {
    try {
        const {
            name, description, color, fee, tuteFee, feeType, classDaysCount,
            gradeSchedules, excludedGrades, teacherName, teacherNames, teacherDescription, teacherImage
        } = req.body;
        if (!name || !name.trim()) return res.status(400).json({ message: 'Name is required' });

        const cleanName = name.trim();
        const existing = await Subject.findOne({ name: cleanName });
        if (existing) return res.status(400).json({ message: 'Subject already exists' });

        const subject = new Subject({
            name: cleanName,
            description,
            color,
            fee: fee || 0,
            tuteFee: tuteFee !== undefined ? Number(tuteFee) : 400,
            feeType: feeType || 'monthly',
            classDaysCount: classDaysCount || 5,
            gradeSchedules: gradeSchedules || [],
            excludedGrades: Array.isArray(excludedGrades) ? excludedGrades : []
        });
        await subject.save();

        await syncTeacherAssignments({
            targetSubjectName: subject.name,
            oldSubjectName: null,
            teacherNames,
            teacherName,
            teacherDescription,
            teacherImage
        });

        res.status(201).json(subject);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.updateSubject = async (req, res) => {
    try {
        const subjectName = decodeURIComponent(req.params.subjectName);
        const {
            name, description, color, fee, tuteFee, feeType, classDaysCount,
            gradeSchedules, excludedGrades, teacherName, teacherNames, teacherDescription, teacherImage
        } = req.body;

        const existingSubject = await Subject.findOne({ name: subjectName });
        if (!existingSubject) {
            return res.status(404).json({ message: 'Subject not found' });
        }

        const updateData = {};
        const cleanNewName = name !== undefined ? name.trim() : existingSubject.name;
        if (name !== undefined && cleanNewName) updateData.name = cleanNewName;
        if (description !== undefined) updateData.description = description;
        if (color !== undefined) updateData.color = color;
        if (fee !== undefined) updateData.fee = fee;
        if (tuteFee !== undefined) updateData.tuteFee = Number(tuteFee);
        if (feeType !== undefined) updateData.feeType = feeType;
        if (classDaysCount !== undefined) updateData.classDaysCount = classDaysCount;

        if (gradeSchedules !== undefined) {
            updateData.gradeSchedules = gradeSchedules;
            // Any grade explicitly added to gradeSchedules should be un-excluded
            const scheduledGradeNames = gradeSchedules.map(gs => gs.grade);
            const currentExcluded = Array.isArray(excludedGrades) ? excludedGrades : (existingSubject.excludedGrades || []);
            updateData.excludedGrades = currentExcluded.filter(eg => !scheduledGradeNames.includes(eg));
        } else if (excludedGrades !== undefined) {
            updateData.excludedGrades = excludedGrades;
        }

        const subject = await Subject.findOneAndUpdate({ name: subjectName }, updateData, { new: true });

        // Cascade rename across teachers, student enrollments, and tute price config
        if (cleanNewName && cleanNewName !== subjectName) {
            const affectedTeachers = await User.find({
                role: 'teacher',
                $or: [{ assignedSubject: subjectName }, { assignedSubjects: subjectName }]
            });
            for (const teacher of affectedTeachers) {
                const updatedList = normalizeTeacherSubjectsList(teacher).map(s => (s === subjectName ? cleanNewName : s));
                teacher.assignedSubjects = Array.from(new Set(updatedList));
                if (teacher.assignedSubject === subjectName || !teacher.assignedSubject) {
                    teacher.assignedSubject = teacher.assignedSubjects[0] || cleanNewName;
                }
                await teacher.save();
            }

            await Student.updateMany(
                { "enrollments.subject": subjectName },
                { "$set": { "enrollments.$[elem].subject": cleanNewName } },
                { arrayFilters: [{ "elem.subject": subjectName }] }
            );

            // Migrate tute prices keys "<oldSubject>::<grade>" -> "<newSubject>::<grade>"
            const tuteSetting = await Setting.findOne({ key: 'tute_prices_config' });
            if (tuteSetting && tuteSetting.value && tuteSetting.value.classPrices) {
                const newClassPrices = {};
                let changed = false;
                for (const [k, v] of Object.entries(tuteSetting.value.classPrices)) {
                    if (k.startsWith(`${subjectName}::`)) {
                        const gradePart = k.slice(subjectName.length + 2);
                        newClassPrices[`${cleanNewName}::${gradePart}`] = v;
                        changed = true;
                    } else {
                        newClassPrices[k] = v;
                    }
                }
                if (changed) {
                    tuteSetting.value.classPrices = newClassPrices;
                    tuteSetting.markModified('value');
                    await tuteSetting.save();
                }
            }
        }

        await syncTeacherAssignments({
            targetSubjectName: subject.name,
            oldSubjectName: subjectName,
            teacherNames,
            teacherName,
            teacherDescription,
            teacherImage
        });

        res.json(subject);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// Remove a subject from ONE specific grade without deleting the subject globally or touching teachers
exports.removeSubjectFromGrade = async (req, res) => {
    try {
        const subjectName = decodeURIComponent(req.params.subjectName);
        const { grade, unenrollStudents = false } = req.body;

        if (!grade || !grade.trim()) {
            return res.status(400).json({ message: 'Grade is required' });
        }

        const cleanGrade = grade.trim();
        const subject = await Subject.findOne({ name: subjectName });
        if (!subject) {
            return res.status(404).json({ message: 'Subject not found' });
        }

        // Remove grade from explicit gradeSchedules if present
        if (Array.isArray(subject.gradeSchedules) && subject.gradeSchedules.length > 0) {
            subject.gradeSchedules = subject.gradeSchedules.filter(
                gs => gs.grade.toLowerCase() !== cleanGrade.toLowerCase()
            );
        }

        // Add grade to excludedGrades so name-based/empty-schedule visibility rules won't show it in this grade
        const currentExcluded = Array.isArray(subject.excludedGrades) ? subject.excludedGrades : [];
        if (!currentExcluded.some(g => g.toLowerCase() === cleanGrade.toLowerCase())) {
            subject.excludedGrades = [...currentExcluded, cleanGrade];
        }

        await subject.save();

        // Optional: unenroll students ONLY in this grade if admin explicitly opted in
        let modifiedStudents = 0;
        if (unenrollStudents) {
            const escaped = cleanGrade.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
            const simpleMatch = cleanGrade.match(/^Grade\s*0*(\d+)$/i);
            const gradeRegex = simpleMatch
                ? new RegExp(`^Grade\\s*0*${parseInt(simpleMatch[1], 10)}$`, 'i')
                : new RegExp(`^${escaped}$`, 'i');

            const pullResult = await Student.updateMany(
                { grade: gradeRegex, 'enrollments.subject': subjectName },
                { $pull: { enrollments: { subject: subjectName } } }
            );
            modifiedStudents = pullResult.modifiedCount || 0;
        }

        res.json({
            message: `Subject "${subjectName}" removed from "${cleanGrade}". Teacher assignments and other grades remain intact.`,
            subject,
            modifiedStudents
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.deleteSubject = async (req, res) => {
    try {
        const subjectName = decodeURIComponent(req.params.subjectName);
        const subject = await Subject.findOneAndDelete({ name: subjectName });

        if (!subject) {
            return res.status(404).json({ message: 'Subject not found' });
        }

        // Unlink ONLY this subject from teachers while preserving teacher accounts and their other subjects
        const affectedTeachers = await User.find({
            role: 'teacher',
            $or: [{ assignedSubject: subjectName }, { assignedSubjects: subjectName }]
        });
        for (const teacher of affectedTeachers) {
            const remaining = normalizeTeacherSubjectsList(teacher).filter(s => s !== subjectName);
            teacher.assignedSubjects = remaining;
            teacher.assignedSubject = remaining[0] || '';
            await teacher.save();
        }

        // Remove enrollments from students for this subject
        await Student.updateMany(
            {},
            { $pull: { enrollments: { subject: subjectName } } }
        );

        res.json({
            message: `Subject "${subjectName}" deleted. Associated teacher accounts were preserved.`,
            subjectName
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
