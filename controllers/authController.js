const User = require('../models/User');
const Subject = require('../models/Subject'); // Ensure Subject is imported
const jwt = require('jsonwebtoken');

exports.seedTeachers = async (req, res) => {
    try {
        const teacherData = [
            {
                subjectName: "Mathematics",
                username: "Keshara Rathnayaka",
                role: "teacher",
                image: "/teachers/keshara.jpg",
                description: "Software Engineering(Hons)"
            },
            {
                subjectName: "Science",
                username: "Yasiru Hasaranga",
                role: "teacher",
                image: "/teachers/yasiru.jpg",
                description: "National Diploma in Teaching(Science)"
            },
            {
                subjectName: "English",
                username: "Malith Jyawardhana",
                role: "teacher",
                image: "/teachers/malith.jpg",
                description: "Diploma in English"
            },
            {
                subjectName: "ICT",
                username: "Nilushka Purnima",
                role: "teacher",
                image: "/teachers/nilushka.jpg",
                description: "Software Engineering(Hons)"
            },
            {
                subjectName: "Business and Accounting Studies",
                username: "Danushpa C Rajapaksha",
                role: "teacher",
                image: "/teachers/danushpa.jpg",
                description: "Bsc Business Management SP"
            },
            {
                subjectName: "Grade 05 Scholarship", // Matched with DB
                username: "Ravindra Sirimanna",
                role: "teacher",
                image: "/teachers/ravindra.jpg",
                description: "Government National School Teacher"
            }
        ];

        let results = [];

        for (const data of teacherData) {
            const subject = await Subject.findOne({ name: data.subjectName });

            if (!subject) {
                results.push(`Warning: Subject '${data.subjectName}' not found.`);
                continue;
            }

            const userExists = await User.findOne({ username: data.username });
            if (!userExists) {
                await User.create({
                    username: data.username,
                    password: 'password',
                    role: 'teacher',
                    assignedSubject: subject.name,
                    assignedSubjects: [subject.name],
                    image: data.image,
                    description: data.description
                });
                results.push(`Created: ${data.username}`);
            } else {
                const merged = Array.from(new Set([...(userExists.assignedSubjects || []), ...(userExists.assignedSubject ? [userExists.assignedSubject] : []), subject.name].filter(Boolean)));
                userExists.assignedSubjects = merged;
                userExists.assignedSubject = merged[0] || subject.name;
                userExists.role = 'teacher';
                if (!userExists.image && data.image) userExists.image = data.image;
                if (!userExists.description && data.description) userExists.description = data.description;
                await userExists.save();
                results.push(`Updated: ${data.username}`);
            }
        }

        // Note: Custom teacher accounts created through the admin panel are intentionally preserved.
        res.json({ message: "Seeding Complete", details: results });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const getNormalizedTeacherSubjects = (user) => {
    const raw = [];
    if (Array.isArray(user?.assignedSubjects)) raw.push(...user.assignedSubjects);
    if (user?.assignedSubject) raw.push(user.assignedSubject);
    return Array.from(new Set(raw.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)));
};

const normalizeTeacherGrades = (grades) => {
    if (!Array.isArray(grades)) return [];
    return Array.from(new Set(grades.map(g => (typeof g === 'string' ? g.trim() : '')).filter(Boolean)));
};

const generateToken = (id) => {
    return jwt.sign({ id }, process.env.JWT_SECRET || 'secret123', {
        expiresIn: '30d',
    });
};

// @desc    Auth user & get token
// @route   POST /api/auth/login
// @access  Public
exports.loginUser = async (req, res) => {
    try {
        const { username, password, role } = req.body;

        const user = await User.findOne({ username });

        if (user && (await user.matchPassword(password))) {
            // Strict Role Check
            if (role && user.role !== role) {
                return res.status(403).json({
                    message: `Access Denied: You cannot login as ${role} with a ${user.role} account.`
                });
            }

            const assignedSubjects = getNormalizedTeacherSubjects(user);
            const assignedGrades = normalizeTeacherGrades(user.assignedGrades);
            res.json({
                _id: user._id,
                username: user.username,
                role: user.role,
                assignedSubject: assignedSubjects[0] || user.assignedSubject || '',
                assignedSubjects,
                assignedGrades,
                token: generateToken(user._id),
            });
        } else {
            res.status(401).json({ message: 'Invalid username or password' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Register a new user (Admin)
// @route   POST /api/auth/register
// @access  Public (Should be protected or removed in production after initial setup)
exports.registerUser = async (req, res) => {
    try {
        const { username, password } = req.body;

        const userExists = await User.findOne({ username });

        if (userExists) {
            return res.status(400).json({ message: 'User already exists' });
        }

        const user = await User.create({
            username,
            password,
        });

        if (user) {
            res.status(201).json({
                _id: user._id,
                username: user.username,
                token: generateToken(user._id),
            });
        } else {
            res.status(400).json({ message: 'Invalid user data' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
// @desc    Create a new teacher account (Admin only)
// @route   POST /api/auth/create-teacher
// @access  Private (Admin)
exports.createTeacher = async (req, res) => {
    try {
        const { username, password, assignedSubject, assignedSubjects, assignedGrades, description, image } = req.body;

        if (!username || !password) {
            return res.status(400).json({ message: 'Username and password are required' });
        }

        const cleanUsername = username.trim();
        const userExists = await User.findOne({ username: cleanUsername });

        if (userExists) {
            return res.status(400).json({ message: 'User already exists' });
        }

        const rawList = Array.isArray(assignedSubjects)
            ? assignedSubjects
            : (assignedSubject ? [assignedSubject] : []);
        const normalizedSubjects = Array.from(new Set(rawList.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)));

        const normalizedGrades = normalizeTeacherGrades(assignedGrades);

        // Enforce teacher role
        const user = await User.create({
            username: cleanUsername,
            password,
            plainPassword: password,
            role: 'teacher',
            assignedSubject: normalizedSubjects[0] || '',
            assignedSubjects: normalizedSubjects,
            assignedGrades: normalizedGrades,
            description: description || '',
            image: image || ''
        });

        if (user) {
            res.status(201).json({
                _id: user._id,
                username: user.username,
                role: user.role,
                assignedSubject: user.assignedSubject,
                assignedSubjects: user.assignedSubjects,
                assignedGrades: user.assignedGrades || [],
                description: user.description,
                image: user.image,
                plainPassword: user.plainPassword || password
            });
        } else {
            res.status(400).json({ message: 'Invalid user data' });
        }
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Update a teacher account (Admin only)
// @route   PUT /api/auth/teachers/:id
// @access  Private (Admin)
exports.updateTeacher = async (req, res) => {
    try {
        const { id } = req.params;
        const { username, password, assignedSubject, assignedSubjects, assignedGrades, description, image } = req.body;

        const teacher = await User.findById(id);
        if (!teacher || teacher.role !== 'teacher') {
            return res.status(404).json({ message: 'Teacher not found' });
        }

        if (username !== undefined && username.trim()) {
            const cleanUsername = username.trim();
            if (cleanUsername !== teacher.username) {
                const duplicate = await User.findOne({ username: cleanUsername, _id: { $ne: id } });
                if (duplicate) {
                    return res.status(400).json({ message: `Username "${cleanUsername}" is already in use` });
                }
                teacher.username = cleanUsername;
            }
        }

        if (assignedSubjects !== undefined && Array.isArray(assignedSubjects)) {
            const normalized = Array.from(new Set(assignedSubjects.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)));
            teacher.assignedSubjects = normalized;
            teacher.assignedSubject = normalized[0] || '';
        } else if (assignedSubject !== undefined) {
            const cleanSub = typeof assignedSubject === 'string' ? assignedSubject.trim() : '';
            if (cleanSub) {
                const merged = Array.from(new Set([cleanSub, ...(teacher.assignedSubjects || [])].filter(Boolean)));
                teacher.assignedSubjects = merged;
                teacher.assignedSubject = cleanSub;
            } else {
                teacher.assignedSubjects = [];
                teacher.assignedSubject = '';
            }
        } else {
            // Sync legacy docs
            const normalized = getNormalizedTeacherSubjects(teacher);
            teacher.assignedSubjects = normalized;
            teacher.assignedSubject = normalized[0] || '';
        }

        if (assignedGrades !== undefined) {
            teacher.assignedGrades = normalizeTeacherGrades(assignedGrades);
        }
        if (description !== undefined) teacher.description = description;
        if (image !== undefined) teacher.image = image;
        if (password) {
            teacher.password = password; // mongoose schema hook handles hashing on save
            teacher.plainPassword = password;
        }

        await teacher.save();
        res.json({
            _id: teacher._id,
            username: teacher.username,
            role: teacher.role,
            assignedSubject: teacher.assignedSubject,
            assignedSubjects: teacher.assignedSubjects,
            assignedGrades: teacher.assignedGrades || [],
            description: teacher.description,
            image: teacher.image,
            plainPassword: teacher.plainPassword || password || 'password'
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Delete a teacher account (Admin only)
// @route   DELETE /api/auth/teachers/:id
// @access  Private (Admin)
exports.deleteTeacher = async (req, res) => {
    try {
        const { id } = req.params;
        const teacher = await User.findOneAndDelete({ _id: id, role: 'teacher' });
        if (!teacher) {
            return res.status(404).json({ message: 'Teacher not found' });
        }
        res.json({ message: 'Teacher deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Get all teachers
// @route   GET /api/auth/teachers
// @access  Public
exports.getTeachers = async (req, res) => {
    try {
        const teachers = await User.find({ role: 'teacher' }).select('-password');
        const formattedTeachers = teachers.map(t => {
            const obj = t.toObject();
            const assignedSubjects = getNormalizedTeacherSubjects(obj);
            obj.assignedSubjects = assignedSubjects;
            obj.assignedSubject = assignedSubjects[0] || obj.assignedSubject || '';
            obj.assignedGrades = normalizeTeacherGrades(obj.assignedGrades);
            if (!obj.plainPassword) obj.plainPassword = 'password';
            return obj;
        });
        res.json(formattedTeachers);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

// @desc    Update Admin Credentials (Username & Password)
// @route   PUT /api/auth/admin-credentials
// @access  Private (Admin)
exports.updateAdmin = async (req, res) => {
    try {
        const { currentUsername, currentPassword, newUsername, newPassword } = req.body;

        if (!currentPassword) {
            return res.status(400).json({ message: 'Current password is required to make changes' });
        }

        // Find user by currentUsername or look for any admin
        let user = null;
        if (currentUsername) {
            user = await User.findOne({ username: currentUsername });
        }
        if (!user) {
            user = await User.findOne({ role: 'admin' });
        }

        if (!user) {
            return res.status(404).json({ message: 'Admin account not found' });
        }

        // Verify current password
        const isMatch = await user.matchPassword(currentPassword);
        if (!isMatch) {
            return res.status(401).json({ message: 'Current password does not match' });
        }

        let updatedFields = [];

        // Update username if requested
        if (newUsername && newUsername.trim() && newUsername.trim() !== user.username) {
            const trimmedUser = newUsername.trim();
            const existing = await User.findOne({ username: trimmedUser });
            if (existing && existing._id.toString() !== user._id.toString()) {
                return res.status(400).json({ message: `Username '${trimmedUser}' is already taken` });
            }
            user.username = trimmedUser;
            updatedFields.push('username');
        }

        // Update password if requested
        if (newPassword && newPassword.trim()) {
            const trimmedPass = newPassword.trim();
            if (trimmedPass.length < 4) {
                return res.status(400).json({ message: 'New password must be at least 4 characters long' });
            }
            user.password = trimmedPass; // pre-save hook hashes with bcrypt
            user.plainPassword = trimmedPass;
            updatedFields.push('password');
        }

        if (updatedFields.length === 0) {
            return res.status(400).json({ message: 'No changes provided for username or password' });
        }

        await user.save();

        res.json({
            success: true,
            message: `Admin ${updatedFields.join(' and ')} updated successfully!`,
            user: {
                _id: user._id,
                username: user.username,
                role: user.role,
                token: generateToken(user._id)
            }
        });
    } catch (error) {
        console.error('Update Admin Error:', error);
        res.status(500).json({ message: error.message });
    }
};

