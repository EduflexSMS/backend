const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    role: { type: String, default: 'admin' },
    assignedSubject: { type: String }, // Primary assigned subject for teachers (kept for compatibility)
    assignedSubjects: { type: [String], default: [] }, // Multiple assigned subjects for teachers
    assignedGrades: { type: [String], default: [] }, // Assigned grades for teachers (empty = all grades)
    image: { type: String }, // URL or path to image
    description: { type: String }, // Teacher qualifications/bio
    plainPassword: { type: String } // Plaintext credential readable by admin
}, { timestamps: true });

// Hash password before saving
// Hash password before saving
userSchema.pre('save', async function () {
    if (!this.isModified('password')) return;
    this.password = await bcrypt.hash(this.password, 10);
});

// Compare password
userSchema.methods.matchPassword = async function (enteredPassword) {
    return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('User', userSchema);
