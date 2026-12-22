import { HttpStatus, NotFoundException } from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import { CreateCategoryDto } from '../categories/dto/create-category.dto';
import { money, toToolError, validateAs } from './space-tool';

describe('space tool helpers', () => {
  it('validates a tool input with the endpoint DTO', async () => {
    await expect(
      validateAs(CreateCategoryDto, { name: 'Coffee', monthlyLimit: 10 }),
    ).resolves.toMatchObject({ name: 'Coffee', monthlyLimit: 10 });
    await expect(
      validateAs(CreateCategoryDto, { name: '', color: 'red' }),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
  });

  it('turns HTTP errors into something the model can act on', () => {
    expect(
      toToolError(
        new AppException('WALLET_NOT_FOUND', HttpStatus.NOT_FOUND, 'Gone', {
          id: 'w1',
        }),
      ),
    ).toEqual({
      error: 'WALLET_NOT_FOUND',
      message: 'Gone',
      details: { id: 'w1' },
    });
  });

  it('reports validation and other HTTP errors with generic codes', async () => {
    const invalid = await validateAs(CreateCategoryDto, { name: '' }).catch(
      (e: unknown) => e,
    );
    expect(toToolError(invalid)).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(toToolError(new NotFoundException('x'))).toMatchObject({
      error: 'HTTP_ERROR',
    });
  });

  it('leaves non-HTTP errors (bugs) to the caller', () => {
    expect(toToolError(new Error('boom'))).toBeNull();
  });

  it('rounds money to 4 decimal places', () => {
    expect(money(500.123456)).toBe(500.1235);
    expect(money(-0.00004)).toBe(-0);
  });
});
