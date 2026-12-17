import type { DataSource } from 'typeorm';
import {
  cleanAllTables,
  createTestDataSource,
} from './create-test-data-source';

describe('Test database safety', () => {
  const configured = {
    DB_NAME: process.env.DB_NAME,
    DB_DATABASE: process.env.DB_DATABASE,
  };
  afterEach(() => {
    process.env.DB_NAME = configured.DB_NAME;
    process.env.DB_DATABASE = configured.DB_DATABASE;
  });

  it('configures both test entry points for streamtube_test before imports', () => {
    expect(process.env.DB_NAME).toBe('streamtube_test');
    expect(process.env.DB_DATABASE).toBe('streamtube_test');
    expect(
      createTestDataSource([], { synchronize: false }).options.database,
    ).toBe('streamtube_test');
  });

  it('rejects development or divergent database variables before connecting', () => {
    process.env.DB_NAME = 'streamtube';
    expect(() => createTestDataSource([])).toThrow(
      'require DB_NAME and DB_DATABASE',
    );
    process.env.DB_NAME = 'streamtube_test';
    process.env.DB_DATABASE = 'streamtube';
    expect(() => createTestDataSource([])).toThrow(
      'require DB_NAME and DB_DATABASE',
    );
  });

  it('refuses destructive cleanup outside the shared test database', async () => {
    const query = jest.fn();
    const source = {
      options: { database: 'streamtube' },
      query,
    } as unknown as DataSource;
    await expect(cleanAllTables(source)).rejects.toThrow('Refusing to clean');
    expect(query).not.toHaveBeenCalled();
  });
});
