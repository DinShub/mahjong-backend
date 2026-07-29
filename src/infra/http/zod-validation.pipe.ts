/**
 * Request-body validation from a zod schema.
 *
 * `docs/11-nonfunctional.md` §6 makes an unvalidated payload reaching a service a review blocker,
 * and `contracts/schemas.ts` already holds the schemas both sides use. This is the two-line bridge
 * from one to the other: `@Body(new ZodBody(loginRequestSchema))`.
 *
 * It returns the schema's *output*, not its input, so a schema that trims and lower-cases an email
 * has actually done so by the time a service sees it.
 */

import { BadRequestException } from '@nestjs/common';
import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

export interface ValidationErrorBody {
  code: 'BAD_REQUEST';
  message: string;
  /** `field: reason`, one entry per problem — every problem, not just the first. */
  issues: { path: string; message: string }[];
}

export class ZodBody<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown, _metadata: ArgumentMetadata): T {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;

    const body: ValidationErrorBody = {
      code: 'BAD_REQUEST',
      message: 'request body failed validation',
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
    throw new BadRequestException(body);
  }
}
