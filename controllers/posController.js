const Transaction = require('../models/Transaction');
const Student = require('../models/Student');
const axios = require('axios');
const { getClassDaysCountForMonth } = require('../utils/calendarHelper');

exports.processCheckout = async (req, res) => {
    try {
        const { studentId, items, totalAmount } = req.body;

        if (!studentId || !items || items.length === 0) {
            return res.status(400).json({ message: 'Missing required checkout information.' });
        }

        const student = await Student.findById(studentId);
        if (!student) {
            return res.status(404).json({ message: 'Student not found.' });
        }

        // 1. Update Student's feePaid statuses & term tutes
        const Subject = require('../models/Subject');
        const Setting = require('../models/Setting');
        const tuteSetting = await Setting.findOne({ key: 'tute_prices_config' }).lean();
        const tuteClassPrices = tuteSetting?.value?.classPrices || {};
        const tuteDefaultPrice = typeof tuteSetting?.value?.defaultPrice === 'number' ? tuteSetting.value.defaultPrice : 400;

        for (const item of items) {
            const enrollment = student.enrollments.find(e => e.subject === item.subject);
            if (enrollment) {
                if (item.itemType === 'tute' || item.term !== undefined) {
                    if (!enrollment.termTutes) enrollment.termTutes = [];
                    const termNum = parseInt(item.term, 10);
                    let resolvedTuteFee = item.amount;
                    if (resolvedTuteFee === undefined || resolvedTuteFee === null) {
                        const subjDoc = await Subject.findOne({ name: item.subject }).lean();
                        const exactClassPrice = tuteClassPrices[`${item.subject}::${student.grade}`];
                        resolvedTuteFee = exactClassPrice !== undefined
                            ? Number(exactClassPrice)
                            : (typeof subjDoc?.tuteFee === 'number' ? subjDoc.tuteFee : tuteDefaultPrice);
                    }
                    let tuteRec = enrollment.termTutes.find(t => t.term === termNum);
                    if (tuteRec) {
                        tuteRec.paid = true;
                        tuteRec.issued = true;
                        tuteRec.fee = resolvedTuteFee;
                        tuteRec.issuedDate = new Date();
                    } else {
                        enrollment.termTutes.push({
                            term: termNum,
                            termName: item.termName || `Term ${termNum}`,
                            fee: resolvedTuteFee,
                            paid: true,
                            issued: true,
                            issuedDate: new Date()
                        });
                    }
                } else {
                    const record = enrollment.monthlyRecords.find(r => r.monthIndex === item.month);
                    if (record) {
                        if (item.weekIndex !== undefined) {
                            const subjectObj = await Subject.findOne({ name: item.subject });
                            const currentYear = new Date().getFullYear();
                            const actualClassDaysCount = getClassDaysCountForMonth(subjectObj, student.grade, currentYear, item.month);

                            if (!record.dailyFeesPaid || record.dailyFeesPaid.length === 0) {
                                record.dailyFeesPaid = Array(actualClassDaysCount).fill(false);
                            } else if (record.dailyFeesPaid.length < actualClassDaysCount) {
                                while (record.dailyFeesPaid.length < actualClassDaysCount) {
                                    record.dailyFeesPaid.push(false);
                                }
                            }
                            record.dailyFeesPaid[item.weekIndex] = true;

                            // Auto-mark attendance as present when payment is checked out
                            if (!record.attendance || record.attendance.length === 0) {
                                record.attendance = Array(actualClassDaysCount).fill('pending');
                            } else if (record.attendance.length < actualClassDaysCount) {
                                while (record.attendance.length < actualClassDaysCount) {
                                    record.attendance.push('pending');
                                }
                            }
                            record.attendance[item.weekIndex] = 'present';
                        } else {
                            record.feePaid = true;
                            record.feePaidDate = new Date();
                        }
                    }
                }
            }
        }

        // Ensure Mongoose detects the nested array update
        student.markModified('enrollments');
        await student.save();

        // 2. Create Transaction Record
        // Generate a random TXN ID, e.g., TXN-1718292837-ABCD
        const transactionId = 'TXN-' + Date.now().toString().slice(-6) + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();

        const transaction = new Transaction({
            transactionId,
            studentId: student._id,
            studentName: student.name,
            indexNumber: student.indexNumber,
            items,
            totalAmount
        });

        await transaction.save();

        // 3. Prepare WhatsApp & SMS Message (Sinhala or English)
        let waMessage = '';
        let smsMessage = '';

        if (req.body.customMessage) {
            smsMessage = req.body.customMessage;
            waMessage = req.body.customMessage;
        } else if (req.body.language === 'si') {
            const sinhalaMonths = ["ජනවාරි", "පෙබරවාරි", "මාර්තු", "අප්‍රේල්", "මැයි", "ජූනි", "ජූලි", "අගෝස්තු", "සැප්තැම්බර්", "ඔක්තෝබර්", "නොවැම්බර්", "දෙසැම්බර්"];
            smsMessage = `Eduflex පන්ති ගාස්තු ගෙවීම සාර්ථකයි! (ලදුපත)\nසිසුවා: ${student.name} (${student.indexNumber})\nලදුපත් අංකය: ${transactionId}\n`;
            items.forEach(item => {
                if (item.itemType === 'tute' || item.term !== undefined) {
                    const termNameSi = parseInt(item.term, 10) === 1 ? '1 වන වාරය (Term 1)' : parseInt(item.term, 10) === 2 ? '2 වන වාරය (Term 2)' : '3 වන වාරය (Term 3)';
                    smsMessage += `- ${item.subject} (${termNameSi} Tute): රු. ${item.amount}\n`;
                } else {
                    const sMonth = item.month !== undefined && sinhalaMonths[item.month] ? sinhalaMonths[item.month] : item.monthName;
                    const weekText = item.weekName ? ` - ${item.weekName}` : '';
                    smsMessage += `- ${item.subject} (${sMonth}${weekText}): රු. ${item.amount}\n`;
                }
            });
            smsMessage += `ගෙවන ලද මුළු මුදල: රු. ${totalAmount.toLocaleString()}\nතත්ත්වය: මුදල් ගෙවා ඇත\nදිනය: ${new Date().toLocaleDateString()}\nස්තූතියි! Eduflex Institute`;

            waMessage = `✅ *පන්ති ගාස්තු ගෙවීමේ ලදුපත - Eduflex Institute*\n*තත්ත්වය:* ගෙවීම සාර්ථකයි (මුදල් ගෙවා ඇත)\n---------------------------------\n`;
            waMessage += `*සිසුවා:* ${student.name}\n`;
            waMessage += `*Index:* ${student.indexNumber}\n`;
            waMessage += `*ලදුපත් අංකය:* ${transactionId}\n`;
            waMessage += `*දිනය:* ${new Date().toLocaleDateString()}\n\n`;
            waMessage += `*ගෙවූ විෂයන් / අයිතම:*\n`;
            items.forEach(item => {
                if (item.itemType === 'tute' || item.term !== undefined) {
                    const termNameSi = parseInt(item.term, 10) === 1 ? '1 වන වාරය (Term 1)' : parseInt(item.term, 10) === 2 ? '2 වන වාරය (Term 2)' : '3 වන වාරය (Term 3)';
                    waMessage += `- ${item.subject} (${termNameSi} Tute): රු. ${item.amount}\n`;
                } else {
                    const sMonth = item.month !== undefined && sinhalaMonths[item.month] ? sinhalaMonths[item.month] : item.monthName;
                    const weekText = item.weekName ? ` - ${item.weekName}` : '';
                    waMessage += `- ${item.subject} (${sMonth}${weekText}): රු. ${item.amount}\n`;
                }
            });
            waMessage += `\n*ගෙවන ලද මුළු මුදල: රු. ${totalAmount.toFixed(2)}*\n---------------------------------\n`;
            waMessage += `ස්තූතියි!\nEduflex Institute\nදුරකථන: +94789232752`;
        } else {
            smsMessage = `Eduflex Payment Confirmed (Receipt):\nStudent: ${student.name} (${student.indexNumber})\nReceipt: ${transactionId}\n`;
            items.forEach(item => {
                if (item.itemType === 'tute' || item.term !== undefined) {
                    smsMessage += `- ${item.subject} (Term ${item.term} Tute): Rs. ${item.amount}\n`;
                } else {
                    const weekText = item.weekName ? ` - ${item.weekName}` : '';
                    smsMessage += `- ${item.subject} (${item.monthName}${weekText}): Rs. ${item.amount}\n`;
                }
            });
            smsMessage += `Total Paid: Rs. ${totalAmount.toLocaleString()}\nStatus: PAID\nDate: ${new Date().toLocaleDateString()}\nThank you! Eduflex`;

            waMessage = `✅ *Payment Receipt - Eduflex*\n*Status:* Payment Confirmed (PAID)\n---------------------------------\n`;
            waMessage += `*Name:* ${student.name}\n`;
            waMessage += `*Index:* ${student.indexNumber}\n`;
            waMessage += `*Receipt No:* ${transactionId}\n`;
            waMessage += `*Date:* ${new Date().toLocaleDateString()}\n\n`;
            waMessage += `*Paid Items:*\n`;
            items.forEach(item => {
                if (item.itemType === 'tute' || item.term !== undefined) {
                    waMessage += `- ${item.subject} (Term ${item.term} Tute): Rs. ${item.amount}\n`;
                } else {
                    const weekText = item.weekName ? ` - ${item.weekName}` : '';
                    waMessage += `- ${item.subject} (${item.monthName}${weekText}): Rs. ${item.amount}\n`;
                }
            });
            waMessage += `\n*Total Paid: Rs. ${totalAmount.toFixed(2)}*\n---------------------------------\n`;
            waMessage += `Thank you!\nEduflex Institute\nContact: +94789232752`;
        }

        // Send WhatsApp if Ultramsg configured
        const instanceId = process.env.ULTRAMSG_INSTANCE_ID;
        const token = process.env.ULTRAMSG_TOKEN;
        
        let waStatus = 'skipped';
        
        if (student.mobile && instanceId && token) {
             let finalMobile = student.mobile.replace('+', '').trim();
             const formattedMobile = finalMobile + '@c.us';
             const params = new URLSearchParams();
             params.append('token', token);
             params.append('to', formattedMobile);
             params.append('body', waMessage);

             try {
                 await axios.post(`https://api.ultramsg.com/${instanceId}/messages/chat`, params);
                 waStatus = 'sent';
             } catch (waError) {
                 console.error("WhatsApp sending failed during checkout:", waError.message);
                 waStatus = 'failed';
             }
        }

        // 4. Send Normal SMS Receipt via Android Phone (Hutch SIM)
        let smsStatus = 'skipped';

        if (student.mobile) {
            try {
                const { sendSMS } = require('../utils/smsHelper');
                const smsResult = await sendSMS(student.mobile, smsMessage);
                smsStatus = smsResult.status || (smsResult.success ? 'sent' : 'failed');
            } catch (smsErr) {
                console.error("SMS sending error during checkout:", smsErr.message);
                smsStatus = 'failed';
            }
        }

        res.status(200).json({
            message: 'Checkout successful',
            transaction,
            student,
            waStatus,
            smsStatus,
            smsMessage,
            waMessage,
            studentMobile: student.mobile
        });

    } catch (error) {
        console.error("Checkout Error:", error);
        res.status(500).json({ message: error.message });
    }
};
