import { expect, test } from 'vitest';
import { LIMITS } from '../../lib/shared/limits';

test('limits load', () => expect(LIMITS.extractDeadlineMs).toBe(250));
