import { describe, expect, it } from 'vitest';
import { chunk } from './array.utils';

describe('chunk', () => {
  const size = 3;

  const names = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `player ${from + i}`);

  it('yields nothing without usernames', () => {
    expect(chunk(names(0), size)).toEqual([]);
  });

  it('yields a single username in a partial chunk', () => {
    expect(chunk(names(1), size)).toEqual([['player 1']]);
  });

  it('fills exactly one chunk', () => {
    expect(chunk(names(size), size)).toEqual([names(size)]);
  });

  it('starts a new chunk once one is full and yields the last partial one', () => {
    const count = 2 * size + 1;

    expect(chunk(names(count), size)).toEqual([names(size), names(size, size + 1), [`player ${count}`]]);
  });
});
