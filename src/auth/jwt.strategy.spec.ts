import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtStrategy } from './jwt.strategy';
import { AuthService } from './auth.service';

describe('JwtStrategy', () => {
  const configService = {
    get: jest.fn().mockReturnValue('unit-test-jwt-secret-key-at-least-32-chars'),
  } as unknown as ConfigService;

  it('returns active authenticated user from AuthService.loadAuthenticatedUser', async () => {
    const user = { id: 5, userName: 'jdoe', roleCode: 'FIN' };
    const authService = {
      loadAuthenticatedUser: jest.fn().mockResolvedValue(user),
    } as unknown as AuthService;

    const strategy = new JwtStrategy(configService, authService);
    const result = await strategy.validate({ sub: 5, username: 'jdoe', roleCode: 'FIN' });

    expect(result).toEqual(user);
    expect(authService.loadAuthenticatedUser).toHaveBeenCalledWith(5);
  });

  it('throws UnauthorizedException when user session is no longer active', async () => {
    const authService = {
      loadAuthenticatedUser: jest.fn().mockResolvedValue(null),
    } as unknown as AuthService;

    const strategy = new JwtStrategy(configService, authService);
    await expect(
      strategy.validate({ sub: 99, username: 'locked', roleCode: 'CSH' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
