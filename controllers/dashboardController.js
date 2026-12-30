const Student = require('../models/Student');
const Subject = require('../models/Subject');
const User = require('../models/User');

const normalizeSubjectKey = (s) => String(s || '').trim().toLowerCase();

const normalizeTeacherSubjects = (user) => {
    const raw = [];
    if (Array.isArray(user?.assignedSubjects)) raw.push(...user.assignedSubjects);
    if (user?.assignedSubject) raw.push(user.assignedSubject);
    return Array.from(new Set(raw.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)));
};

const normalizeGradeKey = (g) => {
    if (!g) return '';
    return String(g)
        .trim()
        .toLowerCase()
        .replace(/[-–—_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\bgrade\s*0*(\d+)\b/g, 'grade $1');
};

const extractGradeNumber = (g) => {
    const m = String(g || '').match(/(\d+)/);
    return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
};

const formatGradeLabel = (grades) => {
    if (!Array.isArray(grades) || grades.length === 0) return '';
    const nums = Array.from(new Set(grades.map(extractGradeNumber).filter(n => n !== Number.MAX_SAFE_INTEGER))).sort((a, b) => a - b);
    if (nums.length === 0) return grades.join(', ');
    if (nums.length === 1) return `Grade ${nums[0]}`;
    const isConsecutive = nums.every((n, idx) => idx === 0 || n === nums[idx - 1] + 1);
    if (isConsecutive) return `Grades ${nums[0]}–${nums[nums.length - 1]}`;
    return `Grades ${nums.join(', ')}`;
};

exports.getDashboardStats = async (req, res) => {
    try {
        const totalStudents = await Student.countDocuments();
        const totalSubjects = await Subject.countDocuments();
        const totalTeachers = await User.countDocuments({ role: 'teacher' });

        const currentDate = new Date();
        const currentMonthIndex = currentDate.getMonth();

        const [subjects, students, teachers] = await Promise.all([
            Subject.find({}),
            Student.find({}),
            User.find({ role: 'teacher' }).lean()
        ]);

        const subjectStatsList = [];
        const statsBySubjectKey = {};

        subjects.forEach(sub => {
            const subKey = normalizeSubjectKey(sub.name);
            const assignedTeachers = teachers.filter(t =>
                normalizeTeacherSubjects(t).some(ts => normalizeSubjectKey(ts) === subKey)
            );
            const hasGradeSplit = assignedTeachers.length > 1 && assignedTeachers.some(
                t => Array.isArray(t.assignedGrades) && t.assignedGrades.length > 0
            );

            if (hasGradeSplit) {
                const sortedTeachers = [...assignedTeachers].sort((a, b) => {
                    const minA = (a.assignedGrades && a.assignedGrades.length > 0)
                        ? Math.min(...a.assignedGrades.map(extractGradeNumber))
                        : Number.MAX_SAFE_INTEGER;
                    const minB = (b.assignedGrades && b.assignedGrades.length > 0)
                        ? Math.min(...b.assignedGrades.map(extractGradeNumber))
                        : Number.MAX_SAFE_INTEGER;
                    return minA - minB || String(a.username).localeCompare(String(b.username));
                });

                const teacherEntries = sortedTeachers.map(teacher => {
                    const grades = Array.isArray(teacher.assignedGrades) ? teacher.assignedGrades.filter(Boolean) : [];
                    const entry = {
                        key: `${sub.name}__${teacher.username}`,
                        subject: sub.name,
                        teacherName: teacher.username,
                        gradeLabel: formatGradeLabel(grades) || 'All Grades',
                        allowedGradeKeys: new Set(grades.map(normalizeGradeKey)),
                        subjectObj: sub,
                        studentCount: 0,
                        paidFees: 0,
                        activeAttendance: 0
                    };
                    subjectStatsList.push(entry);
                    return entry;
                });
                statsBySubjectKey[subKey] = { split: true, entries: teacherEntries, subjectObj: sub };
            } else {
                const entry = {
                    key: sub.name,
                    subject: sub.name,
                    teacherName: null,
                    gradeLabel: null,
                    allowedGradeKeys: null,
                    subjectObj: sub,
                    studentCount: 0,
                    paidFees: 0,
                    activeAttendance: 0
                };
                subjectStatsList.push(entry);
                statsBySubjectKey[subKey] = { split: false, entries: [entry], subjectObj: sub };
            }
        });

        students.forEach(student => {
            const studentGradeKey = normalizeGradeKey(student.grade);
            student.enrollments.forEach(enrollment => {
                const group = statsBySubjectKey[normalizeSubjectKey(enrollment.subject)];
                if (!group) return; // Ignore if subject doesn't exist anymore

                const matchingEntries = group.split
                    ? group.entries.filter(e => e.allowedGradeKeys.size === 0 || e.allowedGradeKeys.has(studentGradeKey))
                    : group.entries;

                if (matchingEntries.length === 0) return;

                const record = enrollment.monthlyRecords.find(r => r.monthIndex === currentMonthIndex);
                const subjectObj = group.subjectObj;
                const isDailyFee = subjectObj && subjectObj.feeType === 'daily';

                matchingEntries.forEach(subStat => {
                    subStat.studentCount++;

                    if (record) {
                        // Check active attendance (at least one day present/true)
                        const isAttended = record.attendance && record.attendance.some(a => a === 'present' || a === true || a === 'true');
                        if (isAttended) {
                            subStat.activeAttendance++;
                        }

                        // Check paid fees
                        if (enrollment.isFreeCard) {
                            // Free card student
                        } else if (isDailyFee) {
                            const paidDays = record.dailyFeesPaid ? record.dailyFeesPaid.filter(Boolean).length : 0;
                            const classDaysCount = subjectObj?.classDaysCount || 5;
                            subStat.paidFees += (paidDays / classDaysCount);
                        } else {
                            if (record.feePaid) {
                                subStat.paidFees++;
                            }
                        }
                    }
                });
            });
        });

        // Round paidFees to nearest integer for presentation and strip internal fields
        const formattedSubjectStats = subjectStatsList.map(({ allowedGradeKeys, subjectObj, ...stat }) => ({
            ...stat,
            paidFees: Math.round(stat.paidFees)
        }));

        res.json({
            totalStudents,
            totalSubjects,
            teacherCount: totalTeachers,
            subjectStats: formattedSubjectStats
        });

    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.getSubjectDetails = async (req, res) => {
    try {
        const { subjectName } = req.params;
        const { teacher: teacherName } = req.query;
        const currentDate = new Date();
        let currentMonthIndex = req.query.month ? parseInt(req.query.month) : currentDate.getMonth();

        const subjectObj = await Subject.findOne({ name: subjectName });
        const isDailyFee = subjectObj && subjectObj.feeType === 'daily';
        const fee = subjectObj ? subjectObj.fee : 0;

        let allowedGradeKeys = null;
        if (teacherName) {
            const teacherUser = await User.findOne({ username: teacherName, role: 'teacher' }).lean();
            if (teacherUser && Array.isArray(teacherUser.assignedGrades) && teacherUser.assignedGrades.length > 0) {
                allowedGradeKeys = new Set(teacherUser.assignedGrades.map(normalizeGradeKey));
            }
        }

        const students = await Student.find({ "enrollments.subject": subjectName });

        // Group by grade
        const gradeMap = {};

        students.forEach(student => {
            if (allowedGradeKeys && !allowedGradeKeys.has(normalizeGradeKey(student.grade))) {
                return;
            }

            const enrollment = student.enrollments.find(e => e.subject === subjectName);
            if (!enrollment) return;

            const record = enrollment.monthlyRecords.find(r => r.monthIndex === currentMonthIndex);
            
            const grade = student.grade;
            if (!gradeMap[grade]) {
                gradeMap[grade] = {
                    grade,
                    totalStudents: 0,
                    paidStudents: 0,
                    collectedAmount: 0
                };
            }

            gradeMap[grade].totalStudents++;

            if (enrollment.isFreeCard) {
                return;
            }

            if (isDailyFee) {
                const paidDays = (record && record.dailyFeesPaid) ? record.dailyFeesPaid.filter(Boolean).length : 0;
                gradeMap[grade].collectedAmount += paidDays * fee;
                gradeMap[grade].paidStudents += paidDays;
            } else {
                if (record && record.feePaid) {
                    gradeMap[grade].paidStudents++;
                    gradeMap[grade].collectedAmount += fee;
                }
            }
        });

        const formattedStats = Object.values(gradeMap).sort((a, b) => a.grade.localeCompare(b.grade));

        res.json(formattedStats);
    } catch (error) {
        console.error("Error fetching subject details:", error);
        res.status(500).json({ message: error.message });
    }
};
