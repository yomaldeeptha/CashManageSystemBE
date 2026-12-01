import 'reflect-metadata';
import { validateEnv } from './env.validation';

describe('validateEnv', () => {
  it('applies safe test defaults when NODE_ENV is test', () => {
    const validated = validateEnv({ NODE_ENV: 'test' });
    expect(validated.PORT).toBe(4000);
    expect(validated.DATABASE_URL).toContain('postgresql://');
    expect(validated.ACCESS_TOKEN_SECRET.length).toBeGreaterThanOrEqual(16);
    expect(validated.REFRESH_TOKEN_SECRET.length).toBeGreaterThanOrEqual(16);
    expect(validated.MAX_UPLOAD_SIZE_BYTES).toBe(10 * 1024 * 1024);
  });

  it('parses explicit numeric PORT and MAX_UPLOAD_SIZE_BYTES strings', () => {
    const validated = validateEnv({
      NODE_ENV: 'production',
      PORT: '4050',
      DATABASE_URL: 'postgresql://user:pass@db.neon.tech/cms?sslmode=require',
      ACCESS_TOKEN_SECRET: 'production-access-token-secret-32chars',
      REFRESH_TOKEN_SECRET: 'production-refresh-token-secret-32chars',
      MAX_UPLOAD_SIZE_BYTES: '5242880',
    });

    expect(validated.PORT).toBe(4050);
    expect(validated.MAX_UPLOAD_SIZE_BYTES).toBe(5242880);
  });

  it('throws descriptive error when required secrets or DATABASE_URL are missing in non-test env', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'short',
        ACCESS_TOKEN_SECRET: 'short',
        REFRESH_TOKEN_SECRET: 'short',
      }),
    ).toThrow(/Invalid environment configuration/);
  });
});
