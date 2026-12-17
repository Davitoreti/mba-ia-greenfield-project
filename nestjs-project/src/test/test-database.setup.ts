import 'dotenv/config';

// Run before application/config imports: tests must not inherit Compose's dev DB.
process.env.DB_NAME = 'streamtube_test';
process.env.DB_DATABASE = 'streamtube_test';
