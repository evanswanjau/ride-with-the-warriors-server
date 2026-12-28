// Test fixtures for registration data

export const validIndividualRider = {
    firstName: 'John',
    lastName: 'Doe',
    email: 'john.doe@example.com',
    phoneNumber: '0712345678',
    idNumber: '12345678',
    dob: '1990-05-15',
    gender: 'male' as const,
    tshirtSize: 'L',
    emergencyContactName: 'Jane Doe',
    emergencyPhone: '0722345678',
};

export const validTeamMember = (overrides: Partial<typeof validIndividualRider> & { id: string; isCaptain: boolean }) => ({
    ...validIndividualRider,
    ...overrides,
});

export const validTeamDetails = {
    teamName: 'Speed Demons',
    members: [
        validTeamMember({ id: 'member-1', isCaptain: true, firstName: 'Alice', email: 'alice@example.com' }),
        validTeamMember({ id: 'member-2', isCaptain: false, firstName: 'Bob', email: 'bob@example.com' }),
        validTeamMember({ id: 'member-3', isCaptain: false, firstName: 'Charlie', email: 'charlie@example.com' }),
    ],
};

export const validFamilyDetails = {
    guardian: {
        firstName: 'Parent',
        lastName: 'Guardian',
        fullName: 'Parent Guardian',
        dob: '1985-03-20',
        emergencyPhone: '0712345678',
        emergencyContactName: 'Other Parent',
        email: 'parent@example.com',
        phoneNumber: '0712345670',
        relationship: 'parent',
        tshirtSize: 'M',
        participation: 'mom' as const,
    },
    riders: {
        cubs: [
            { id: 'cub-1', firstName: 'Cub', lastName: 'One', dob: '2020-01-15', gender: 'male' as const, tshirtSize: 'XS' },
        ],
        champs: [
            { id: 'champ-1', firstName: 'Champ', lastName: 'One', dob: '2015-06-10', gender: 'female' as const, tshirtSize: 'S' },
        ],
        tigers: [],
    },
};

// Invalid test cases
export const invalidPhoneNumbers = [
    '123456',        // Too short
    '+1234567890',   // Non-Kenyan
    'abcdefghij',    // Letters
    '07123456789',   // Too long
];

export const invalidEmails = [
    'not-an-email',
    '@example.com',
    'test@',
    'test@.com',
];

export const invalidIdNumbers = [
    '123',           // Too short (national IDs are 4-10 digits)
    'AB123',         // Too short for a passport (6-12 letters and digits)
    'AB1234567890X', // Too long for a passport (13)
    '1234567890123', // Too long (13 digits)
    'AB-123456',     // Only letters and digits
];

// Admin fixtures
export const mockAdmin = {
    id: 'admin-1',
    email: 'admin@example.com',
    name: 'Test Admin',
    role: 'admin',
    areas: ['registrations', 'money'],
    passwordHash: '$2b$10$test-hash',
};

export const mockAdminSession = {
    id: 'session-1',
    adminId: 'admin-1',
    token: 'valid-test-token',
    expiresAt: new Date(Date.now() + 3600000), // 1 hour from now
    createdAt: new Date(),
};

export const expiredAdminSession = {
    id: 'session-2',
    adminId: 'admin-1',
    token: 'expired-test-token',
    expiresAt: new Date(Date.now() - 3600000), // 1 hour ago
    createdAt: new Date(),
};
