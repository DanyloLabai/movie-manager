import type { Request, Response } from 'express';
import { AuthController } from '../auth.controller';
import { AuthService } from '../auth.service';

describe('AuthController refresh token delivery', () => {
  const tokens = {
    access_token: 'access',
    refresh_token: 'refresh',
    user: { id: 1, username: 'neo' },
  };
  const authService = {
    signIn: jest.fn().mockResolvedValue(tokens),
  } as unknown as AuthService;
  const controller = new AuthController(authService);
  const cookie = jest.fn();
  const res = { cookie } as unknown as Response;

  const signInAs = (platform?: string) =>
    controller.signIn(
      { email: 'neo@example.com', password: 'password123' },
      {
        headers: platform ? { 'x-client-platform': platform } : {},
      } as Request,
      res,
    );

  it.each(['mobile', 'extension'])(
    'returns the refresh token in the body for x-client-platform=%s',
    async (platform) => {
      await expect(signInAs(platform)).resolves.toMatchObject({
        refresh_token: 'refresh',
      });
    },
  );

  it('keeps web (no header) on the httpOnly cookie only', async () => {
    const result = await signInAs();
    expect(result).not.toHaveProperty('refresh_token');
    expect(cookie).toHaveBeenCalledWith(
      'refresh_token',
      'refresh',
      expect.objectContaining({ httpOnly: true }),
    );
  });

  it('ignores unknown platform values', async () => {
    expect(await signInAs('something-else')).not.toHaveProperty(
      'refresh_token',
    );
  });
});
