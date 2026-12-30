const TeacherPayment = require('../models/TeacherPayment');
const Student = require('../models/Student');
const Subject = require('../models/Subject');
const User = require('../models/User');

const getNormalizedSubjects = (teacher) => {
    const raw = [];
    if (Array.isArray(teacher?.assignedSubjects)) raw.push(...teacher.assignedSubjects);
    if (teacher?.assignedSubject) raw.push(teacher.assignedSubject);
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

exports.getPaymentStats = async (req, res) => {
    try {
        const { teacherId } = req.params;
        const { month, year, subject: requestedSubject } = req.query;

        const teacher = await User.findById(teacherId);
        if (!teacher || teacher.role !== 'teacher') {
            return res.status(404).json({ message: 'Teacher not found' });
        }

        const availableSubjects = getNormalizedSubjects(teacher);
        const targetSubjectName = requestedSubject || availableSubjects[0] || '';

        if (!targetSubjectName) {
            return res.status(404).json({
                message: 'No subject is currently assigned to this teacher.',
                teacherName: teacher.username,
                availableSubjects: []
            });
        }

        const subject = await Subject.findOne({ name: targetSubjectName });

        if (!subject) {
            return res.status(404).json({
                message: `Assigned subject "${targetSubjectName}" not found.`,
                teacherName: teacher.username,
                availableSubjects
            });
        }

        const monthIndex = parseInt(month);
        const yearInt = parseInt(year);

        const students = await Student.find({ "enrollments.subject": subject.name });
        const assignedGrades = Array.isArray(teacher.assignedGrades)
            ? teacher.assignedGrades.map(g => String(g).trim()).filter(Boolean)
            : [];
        const allowedGradeKeys = new Set(assignedGrades.map(normalizeGradeKey));

        let paidCount = 0;
        let totalCollected = 0;

        students.forEach(student => {
            if (allowedGradeKeys.size > 0 && !allowedGradeKeys.has(normalizeGradeKey(student.grade))) {
                return;
            }
            const enrollment = student.enrollments.find(e => e.subject === subject.name);
            if (enrollment) {
                if (enrollment.isFreeCard) {
                    return;
                }

                const record = enrollment.monthlyRecords.find(r => r.monthIndex === monthIndex);
                if (record) {
                    if (subject.feeType === 'daily') {
                        const paidDays = record.dailyFeesPaid ? record.dailyFeesPaid.filter(Boolean).length : 0;
                        totalCollected += paidDays * (subject.fee || 0);
                        if (paidDays > 0) {
                            paidCount++;
                        }
                    } else {
                        if (record.feePaid) {
                            paidCount++;
                            totalCollected += (subject.fee || 0);
                        }
                    }
                }
            }
        });

        const existingPayment = await TeacherPayment.findOne({
            teacher: teacherId,
            subject: subject._id,
            monthIndex: monthIndex,
            year: yearInt
        });

        res.json({
            teacherName: teacher.username,
            subjectName: subject.name,
            availableSubjects,
            subjectFee: subject.fee || 0,
            paidStudentCount: paidCount,
            totalCollected: totalCollected,
            suggestedPayment: totalCollected * 0.8, // 80%
            existingPayment: existingPayment || null
        });

    } catch (error) {
        console.error("Error fetching payment stats:", error);
        res.status(500).json({ message: error.message });
    }
};

exports.createPayment = async (req, res) => {
    try {
        const { teacherId, month, year, totalCollected, paidAmount, subject: requestedSubject } = req.body;

        const teacher = await User.findById(teacherId);
        if (!teacher) return res.status(404).json({ message: 'Teacher not found' });

        const availableSubjects = getNormalizedSubjects(teacher);
        const targetSubjectName = requestedSubject || availableSubjects[0] || '';
        const subject = targetSubjectName ? await Subject.findOne({ name: targetSubjectName }) : null;
        if (!subject) return res.status(404).json({ message: 'Assigned subject not found for this teacher' });

        const monthIndex = parseInt(month);
        const yearInt = parseInt(year);

        // Check for duplicate
        let payment = await TeacherPayment.findOne({
            teacher: teacherId,
            subject: subject._id,
            monthIndex: monthIndex,
            year: yearInt
        });

        if (payment) {
            // Update existing? Or block?
            // Let's allow updating for now if they made a mistake
            payment.totalCollected = totalCollected;
            payment.paidAmount = paidAmount;
            payment.paidDate = Date.now();
            await payment.save();
        } else {
            payment = new TeacherPayment({
                teacher: teacherId,
                subject: subject._id,
                monthIndex: monthIndex,
                year: yearInt,
                totalCollected,
                paidAmount
            });
            await payment.save();
        }

        res.status(201).json(payment);

    } catch (error) {
        console.error("Error creating payment:", error);
        res.status(500).json({ message: error.message });
    }
};

exports.fixFees = async (req, res) => {
    try {
        console.log("Starting Fee Fix Process (v2 - Global Update)...");

        let changes = [];

        // 1. Update All Subject Fees
        const subjects = await Subject.find({});
        for (const subject of subjects) {
            let newFee = 1000; // Default

            // Check for Scholarship
            if (subject.name.toLowerCase().includes('scholarship')) {
                newFee = 1500;
            }

            if (subject.fee !== newFee) {
                const oldFee = subject.fee;
                subject.fee = newFee;
                await subject.save();
                changes.push(`Updated Fee for '${subject.name}': ${oldFee} -> ${newFee}`);
            }
        }

        // 2. Recalculate Processed Payments
        const payments = await TeacherPayment.find({}).populate('subject');

        for (const payment of payments) {
            let subject = payment.subject;
            // Fallback if populate failed
            if (!subject || !subject.name) {
                subject = await Subject.findById(payment.subject);
            }

            if (!subject) continue;

            const monthIndex = payment.monthIndex;

            // Re-fetch students to get current count
            const students = await Student.find({ "enrollments.subject": subject.name });
            let correctTotal = 0;
            students.forEach(student => {
                const enrollment = student.enrollments.find(e => e.subject === subject.name);
                if (enrollment) {
                    if (enrollment.isFreeCard) return;

                    const record = enrollment.monthlyRecords.find(r => r.monthIndex === monthIndex);
                    if (record) {
                        if (subject.feeType === 'daily') {
                            const paidDays = record.dailyFeesPaid ? record.dailyFeesPaid.filter(Boolean).length : 0;
                            correctTotal += paidDays * subject.fee;
                        } else {
                            if (record.feePaid) {
                                correctTotal += subject.fee;
                            }
                        }
                    }
                }
            });

            if (Math.abs(payment.totalCollected - correctTotal) > 1) {
                const oldTotal = payment.totalCollected;
                payment.totalCollected = correctTotal;

                // Recalculate share (80%)
                payment.paidAmount = correctTotal * 0.8;

                await payment.save();
                changes.push(`Fixed payment for ${subject.name} (Month ${monthIndex}): ${oldTotal} -> ${correctTotal}`);
            }
        }

        res.json({ message: "Global Fee Update & Fix Completed", changes });

    } catch (error) {
        console.error("Error fixing fees:", error);
        res.status(500).json({ message: error.message });
    }
};
