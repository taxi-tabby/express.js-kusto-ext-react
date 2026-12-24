/** @type {import('jest').Config} */
module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    testMatch: ['<rootDir>/test/**/*.test.ts'],
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],
    testTimeout: 90000, // some tests run several real builds, on slow CI machines too
    setupFiles: ['<rootDir>/test/setup-env.ts'],
};
