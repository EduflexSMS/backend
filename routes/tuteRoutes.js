const express = require('express');
const router = express.Router();
const Student = require('../models/Student');
const Subject = require('../models/Subject');
const Setting = require('../models/Setting');
const Transaction = require('../models/Transaction');
const { sendSMS } = require('../utils/smsHelper');

// Helper to check if subject name matches Mathematics
function isMathSubject(name) {
    if (!name) return false;
    const lower = name.toLowerCase();
    return lower.includes('math') || lower.includes('ගණිත') || lower.includes('ganitha');
}

// Helper to check if grade is between 6 and 11
function isGrade6To11(gradeStr) {
    if (!gradeStr) return false;
    const num = parseInt(gradeStr.replace(/\D/g, ''), 10);
    return num >= 6 && num <= 11;
}

// Normalize grade string for loose matching (e.g. "Grade 6" <-> "Grade 06")
function normalizeGradeKey(gradeStr) {
    if (!gradeStr) return '';
    return String(gradeStr)
        .trim()
        .toLowerCase()
        .replace(/[-–—_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\bgrade\s*0*(\d+)\b/g, 'grade $1');
}

async function loadTutePriceContext() {
    const [settingDoc, subjects] = await Promise.all([
        Setting.findOne({ key: 'tute_prices_config' }).lean(),
        Subject.find().lean()
    ]);

    const val = settingDoc?.value || {};
    const defaultPrice = (typeof val.defaultPrice === 'number' && !isNaN(val.defaultPrice) && val.defaultPrice >= 0)
        ? val.defaultPrice
        : 400;
    const classPrices = (val.classPrices && typeof val.classPrices === 'object') ? val.classPrices : {};

    const subjectMap = {};
    subjects.forEach(s => { subjectMap[s.name] = s; });

    return { defaultPrice, classPrices, subjects, subjectMap };
}

function resolveClassTuteFee(subjectName, grade, { defaultPrice = 400, classPrices = {}, subjectMap = {} }) {
    const exactKey = `${subjectName}::${grade}`;
    if (classPrices[exactKey] !== undefined && classPrices[exactKey] !== null && classPrices[exactKey] !== '') {
        const num = Number(classPrices[exactKey]);
        if (!isNaN(num) && num >= 0) return num;
    }

    const targetSubjLower = String(subjectName || '').trim().toLowerCase();
    const targetGradeNorm = normalizeGradeKey(grade);
    for (const [k, rawVal] of Object.entries(classPrices)) {
        const sepIdx = k.indexOf('::');
        if (sepIdx === -1) continue;
        const sPart = k.slice(0, sepIdx).trim().toLowerCase();
        const gPart = normalizeGradeKey(k.slice(sepIdx + 2));
        if (sPart === targetSubjLower && gPart === targetGradeNorm) {
            const num = Number(rawVal);
            if (!isNaN(num) && num >= 0) return num;
        }
    }

    const subjObj = subjectMap[subjectName];
    if (subjObj && typeof subjObj.tuteFee === 'number' && !isNaN(subjObj.tuteFee) && subjObj.tuteFee >= 0) {
        return subjObj.tuteFee;
    }

    return defaultPrice;
}

// GET /api/tutes/prices
// Retrieve editable per-class tute prices and subject defaults
router.get('/prices', async (req, res) => {
    try {
        const { defaultPrice, classPrices, subjects } = await loadTutePriceContext();
        res.json({
            success: true,
            defaultPrice,
            classPrices,
            subjects: subjects.map(s => ({
                _id: s._id,
                name: s.name,
                tuteFee: typeof s.tuteFee === 'number' ? s.tuteFee : defaultPrice,
                gradeSchedules: s.gradeSchedules || [],
                excludedGrades: s.excludedGrades || []
            }))
        });
    } catch (err) {
        console.error('[Tute Routes] Error loading tute prices:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// PUT /api/tutes/prices
// Save editable per-class tute prices (keyed by "<subject>::<grade>") and optional default/subject fees
router.put('/prices', async (req, res) => {
    try {
        const { defaultPrice, classPrices, subjectDefaults } = req.body;

        const existingDoc = await Setting.findOne({ key: 'tute_prices_config' });
        const prevVal = existingDoc?.value || {};

        let nextDefault = typeof prevVal.defaultPrice === 'number' ? prevVal.defaultPrice : 400;
        if (defaultPrice !== undefined && defaultPrice !== null && defaultPrice !== '') {
            const parsed = Number(defaultPrice);
            if (isNaN(parsed) || parsed < 0) {
                return res.status(400).json({ success: false, message: 'Default price must be a non-negative number' });
            }
            nextDefault = parsed;
        }

        const nextClassPrices = {};
        if (classPrices && typeof classPrices === 'object') {
            for (const [key, rawVal] of Object.entries(classPrices)) {
                if (rawVal === '' || rawVal === null || rawVal === undefined) continue;
                const num = Number(rawVal);
                if (isNaN(num) || num < 0) {
                    return res.status(400).json({ success: false, message: `Invalid price for ${key}` });
                }
                nextClassPrices[key] = num;
            }
        } else if (prevVal.classPrices) {
            Object.assign(nextClassPrices, prevVal.classPrices);
        }

        const nextValue = {
            defaultPrice: nextDefault,
            classPrices: nextClassPrices
        };

        await Setting.findOneAndUpdate(
            { key: 'tute_prices_config' },
            { value: nextValue },
            { upsert: true, new: true }
        );

        if (subjectDefaults && typeof subjectDefaults === 'object') {
            for (const [subjName, rawFee] of Object.entries(subjectDefaults)) {
                if (rawFee === '' || rawFee === null || rawFee === undefined) continue;
                const parsedFee = Number(rawFee);
                if (!isNaN(parsedFee) && parsedFee >= 0) {
                    await Subject.updateOne({ name: subjName }, { $set: { tuteFee: parsedFee } });
                }
            }
        }

        res.json({
            success: true,
            message: 'Tute prices updated successfully',
            defaultPrice: nextDefault,
            classPrices: nextClassPrices
        });
    } catch (err) {
        console.error('[Tute Routes] Error saving tute prices:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET /api/tutes/students
// Fetch students with termTutes and resolved per-class tuteFee
router.get('/students', async (req, res) => {
    try {
        const { grade, subject, search } = req.query;

        const filter = {};
        if (grade && grade !== 'all') {
            filter.grade = grade;
        }

        if (search && search.trim()) {
            const s = search.trim();
            filter.$or = [
                { name: { $regex: s, $options: 'i' } },
                { indexNumber: { $regex: s, $options: 'i' } },
                { mobile: { $regex: s, $options: 'i' } }
            ];
        }

        const [allStudents, priceCtx] = await Promise.all([
            Student.find(filter).sort({ indexNumber: 1 }),
            loadTutePriceContext()
        ]);

        const matchingStudents = allStudents.filter(stu => {
            if (subject && subject !== 'all') {
                return stu.enrollments.some(e => e.subject === subject);
            }
            if (subject === 'all') {
                return stu.enrollments.length > 0;
            }
            const hasMath = stu.enrollments.some(e => isMathSubject(e.subject));
            const validGrade = grade && grade !== 'all' ? true : isGrade6To11(stu.grade);
            return hasMath && validGrade;
        });

        const studentsWithTutes = matchingStudents.map(stu => {
            const studentObj = stu.toObject();
            const targetEnrollment = (subject && subject !== 'all')
                ? studentObj.enrollments.find(e => e.subject === subject)
                : (studentObj.enrollments.find(e => isMathSubject(e.subject)) || studentObj.enrollments[0]);

            const subjectName = targetEnrollment ? targetEnrollment.subject : (subject && subject !== 'all' ? subject : 'Mathematics');
            const configuredFee = resolveClassTuteFee(subjectName, studentObj.grade, priceCtx);
            const existingTutes = (targetEnrollment && targetEnrollment.termTutes) || [];

            const terms = [1, 2, 3].map(termNum => {
                const found = existingTutes.find(t => t.term === termNum);
                if (found) {
                    return {
                        ...found,
                        fee: (found.issued || found.paid) ? (found.fee ?? configuredFee) : configuredFee
                    };
                }
                return {
                    term: termNum,
                    termName: `Term ${termNum}`,
                    fee: configuredFee,
                    paid: false,
                    issued: false,
                    issuedDate: null,
                    transactionId: null
                };
            });

            return {
                _id: studentObj._id,
                name: studentObj.name,
                grade: studentObj.grade,
                mobile: studentObj.mobile,
                indexNumber: studentObj.indexNumber,
                mathSubject: subjectName,
                subjectName,
                configuredTuteFee: configuredFee,
                terms
            };
        });

        let totalIssuedTerm1 = 0;
        let totalIssuedTerm2 = 0;
        let totalIssuedTerm3 = 0;
        let totalRevenue = 0;

        studentsWithTutes.forEach(s => {
            s.terms.forEach(t => {
                if (t.issued || t.paid) {
                    if (t.term === 1) totalIssuedTerm1++;
                    if (t.term === 2) totalIssuedTerm2++;
                    if (t.term === 3) totalIssuedTerm3++;
                    totalRevenue += (Number(t.fee) || 0);
                }
            });
        });

        res.json({
            success: true,
            totalStudents: studentsWithTutes.length,
            stats: {
                totalIssuedTerm1,
                totalIssuedTerm2,
                totalIssuedTerm3,
                totalRevenue
            },
            defaultPrice: priceCtx.defaultPrice,
            classPrices: priceCtx.classPrices,
            students: studentsWithTutes
        });

    } catch (err) {
        console.error('[Tute Routes] Error fetching students:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/tutes/issue
// Issue a Term Tute using configured class price (or explicit override) and dispatch Hutch SIM SMS
router.post('/issue', async (req, res) => {
    try {
        const { studentId, term, subject, fee, language = 'si' } = req.body;

        if (!studentId || !term) {
            return res.status(400).json({ success: false, message: 'studentId and term are required' });
        }

        const [student, priceCtx] = await Promise.all([
            Student.findById(studentId),
            loadTutePriceContext()
        ]);
        if (!student) {
            return res.status(404).json({ success: false, message: 'Student not found' });
        }

        let enrollment = student.enrollments.find(e => subject ? e.subject === subject : isMathSubject(e.subject));
        if (!enrollment) {
            enrollment = student.enrollments.find(e => isMathSubject(e.subject)) || student.enrollments[0];
        }

        if (!enrollment) {
            return res.status(400).json({ success: false, message: 'Student is not enrolled in this subject' });
        }

        const resolvedFee = (fee !== undefined && fee !== null && fee !== '' && !isNaN(Number(fee)) && Number(fee) >= 0)
            ? Number(fee)
            : resolveClassTuteFee(enrollment.subject, student.grade, priceCtx);

        if (!enrollment.termTutes) {
            enrollment.termTutes = [];
        }

        let tuteRecord = enrollment.termTutes.find(t => t.term === parseInt(term, 10));
        const transactionId = 'TXN-TUTE-' + Date.now().toString().slice(-6) + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();

        if (tuteRecord) {
            tuteRecord.paid = true;
            tuteRecord.issued = true;
            tuteRecord.fee = resolvedFee;
            tuteRecord.issuedDate = new Date();
            tuteRecord.transactionId = transactionId;
        } else {
            enrollment.termTutes.push({
                term: parseInt(term, 10),
                termName: `Term ${term}`,
                fee: resolvedFee,
                paid: true,
                issued: true,
                issuedDate: new Date(),
                transactionId
            });
        }

        student.markModified('enrollments');
        await student.save();

        const transaction = new Transaction({
            transactionId,
            studentId: student._id,
            studentName: student.name,
            indexNumber: student.indexNumber,
            items: [{
                itemType: 'tute',
                subject: enrollment.subject,
                term: parseInt(term, 10),
                termName: `Term ${term} Tute`,
                amount: resolvedFee
            }],
            totalAmount: resolvedFee
        });
        await transaction.save();

        const dateStr = new Date().toLocaleDateString('en-GB');
        const termNameSi = parseInt(term, 10) === 1 ? '1 වන වාරය (Term 1)' : parseInt(term, 10) === 2 ? '2 වන වාරය (Term 2)' : '3 වන වාරය (Term 3)';

        const smsMessage = language === 'si'
            ? `Eduflex Tute Receipt:\nසිසුවා: ${student.name} (${student.indexNumber})\nවිෂය: ${enrollment.subject} (${student.grade})\nවාරය: ${termNameSi} Tute\nගාස්තුව: රු. ${resolvedFee}.00\nලදුපත් අංකය: ${transactionId}\nදිනය: ${dateStr}\nටියුට් එක සාර්ථකව නිකුත් කරන ලදී.\nස්තූතියි! Eduflex Institute`
            : `Eduflex Tute Receipt:\nStudent: ${student.name} (${student.indexNumber})\nSubject: ${enrollment.subject} (${student.grade})\nTerm: Term ${term} Tute\nFee: Rs. ${resolvedFee}.00\nReceipt: ${transactionId}\nDate: ${dateStr}\nTute issued successfully.\nThank you! Eduflex Institute`;

        const waMessage = `✅ *Tute Payment Receipt - Eduflex*\n---------------------------------\n` +
            `*සිසුවා:* ${student.name}\n` +
            `*Index:* ${student.indexNumber}\n` +
            `*විෂය:* ${enrollment.subject} (${student.grade})\n` +
            `*වාරය:* ${termNameSi} Tute\n` +
            `*ගාස්තුව:* රු. ${resolvedFee}.00\n` +
            `*ලදුපත් අංකය:* ${transactionId}\n` +
            `*දිනය:* ${dateStr}\n---------------------------------\n` +
            `ටියුට් එක සාර්ථකව නිකුත් කරන ලදී.\nස්තූතියි!\nEduflex Institute`;

        let smsResult = { success: false, status: 'skipped' };
        if (student.mobile) {
            try {
                smsResult = await sendSMS(student.mobile, smsMessage);
            } catch (smsErr) {
                console.error('[Tute Routes] SMS dispatch error:', smsErr.message);
                smsResult = { success: false, status: 'failed', error: smsErr.message };
            }
        }

        res.json({
            success: true,
            message: `Term ${term} Tute issued successfully!`,
            studentId: student._id,
            term: parseInt(term, 10),
            fee: resolvedFee,
            transactionId,
            smsResult,
            smsMessage,
            waMessage,
            studentMobile: student.mobile
        });

    } catch (err) {
        console.error('[Tute Routes] Error issuing tute:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/tutes/toggle
// Toggle status back to pending if marked erroneously
router.post('/toggle', async (req, res) => {
    try {
        const { studentId, term, subject } = req.body;

        const student = await Student.findById(studentId);
        if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

        const enrollment = student.enrollments.find(e => subject ? e.subject === subject : isMathSubject(e.subject));
        if (!enrollment || !enrollment.termTutes) {
            return res.status(400).json({ success: false, message: 'No term tutes found' });
        }

        const tuteRecord = enrollment.termTutes.find(t => t.term === parseInt(term, 10));
        if (tuteRecord) {
            tuteRecord.issued = !tuteRecord.issued;
            tuteRecord.paid = tuteRecord.issued;
            tuteRecord.issuedDate = tuteRecord.issued ? new Date() : null;
        }

        student.markModified('enrollments');
        await student.save();

        res.json({
            success: true,
            message: 'Tute status updated',
            tuteRecord
        });

    } catch (err) {
        console.error('[Tute Routes] Error toggling tute:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// PUT /api/tutes/update-fee
// Update the fee of an already-issued term tute (and sync matching transaction if present)
router.put('/update-fee', async (req, res) => {
    try {
        const { studentId, term, subject, fee } = req.body;
        const parsedFee = Number(fee);

        if (!studentId || !term || isNaN(parsedFee) || parsedFee < 0) {
            return res.status(400).json({ success: false, message: 'Valid studentId, term, and non-negative fee are required' });
        }

        const student = await Student.findById(studentId);
        if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

        let enrollment = student.enrollments.find(e => subject ? e.subject === subject : isMathSubject(e.subject));
        if (!enrollment) {
            enrollment = student.enrollments.find(e => isMathSubject(e.subject)) || student.enrollments[0];
        }
        if (!enrollment || !enrollment.termTutes) {
            return res.status(400).json({ success: false, message: 'No term tutes found for this enrollment' });
        }

        const termNum = parseInt(term, 10);
        const tuteRecord = enrollment.termTutes.find(t => t.term === termNum);
        if (!tuteRecord) {
            return res.status(404).json({ success: false, message: 'Term tute record not found' });
        }

        tuteRecord.fee = parsedFee;
        student.markModified('enrollments');
        await student.save();

        if (tuteRecord.transactionId) {
            const txn = await Transaction.findOne({ transactionId: tuteRecord.transactionId });
            if (txn && Array.isArray(txn.items)) {
                let updated = false;
                txn.items.forEach(item => {
                    if (item.itemType === 'tute' && item.term === termNum) {
                        item.amount = parsedFee;
                        updated = true;
                    }
                });
                if (updated) {
                    txn.totalAmount = txn.items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
                    txn.markModified('items');
                    await txn.save();
                }
            }
        }

        res.json({
            success: true,
            message: 'Issued tute fee updated successfully',
            tuteRecord
        });
    } catch (err) {
        console.error('[Tute Routes] Error updating tute fee:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/tutes/resend-sms
// Re-send Hutch SIM SMS for an already issued tute
router.post('/resend-sms', async (req, res) => {
    try {
        const { studentId, term, subject, language = 'si' } = req.body;

        const [student, priceCtx] = await Promise.all([
            Student.findById(studentId),
            loadTutePriceContext()
        ]);
        if (!student) return res.status(404).json({ success: false, message: 'Student not found' });

        const enrollment = student.enrollments.find(e => subject ? e.subject === subject : isMathSubject(e.subject));
        const tuteRecord = enrollment?.termTutes?.find(t => t.term === parseInt(term, 10));

        const fee = tuteRecord?.fee ?? resolveClassTuteFee(enrollment?.subject || subject || 'Mathematics', student.grade, priceCtx);
        const transactionId = tuteRecord?.transactionId || 'TXN-TUTE-CONFIRMED';
        const dateStr = tuteRecord?.issuedDate ? new Date(tuteRecord.issuedDate).toLocaleDateString('en-GB') : new Date().toLocaleDateString('en-GB');
        const termNameSi = parseInt(term, 10) === 1 ? '1 වන වාරය (Term 1)' : parseInt(term, 10) === 2 ? '2 වන වාරය (Term 2)' : '3 වන වාරය (Term 3)';

        const smsMessage = language === 'si'
            ? `Eduflex Tute Receipt:\nසිසුවා: ${student.name} (${student.indexNumber})\nවිෂය: ${enrollment?.subject || 'Mathematics'} (${student.grade})\nවාරය: ${termNameSi} Tute\nගාස්තුව: රු. ${fee}.00\nලදුපත් අංකය: ${transactionId}\nදිනය: ${dateStr}\nටියුට් එක සාර්ථකව නිකුත් කරන ලදී.\nස්තූතියි! Eduflex Institute`
            : `Eduflex Tute Receipt:\nStudent: ${student.name} (${student.indexNumber})\nSubject: ${enrollment?.subject || 'Mathematics'} (${student.grade})\nTerm: Term ${term} Tute\nFee: Rs. ${fee}.00\nReceipt: ${transactionId}\nDate: ${dateStr}\nTute issued successfully.\nThank you! Eduflex Institute`;

        let smsResult = { success: false };
        if (student.mobile) {
            smsResult = await sendSMS(student.mobile, smsMessage);
        }

        res.json({
            success: true,
            message: 'SMS sent to ' + student.mobile,
            smsResult,
            smsMessage
        });

    } catch (err) {
        console.error('[Tute Routes] Error resending SMS:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
