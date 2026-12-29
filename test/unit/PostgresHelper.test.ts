/**
 * PostgresHelper Tests
 */

import { describe, it, expect } from 'vitest';
import {
  castToDatetime,
  castToBoolean,
  castToIntegerArray,
  castToNumericArray,
  castToStringArray,
  castToBooleanArray,
  castToJson,
  pgArrayParse,
  makeLikeString,
  Now,
  Null,
  True,
  False,
  pgIntArray,
  pgStringArray,
  TimeAfter,
  DayAfter,
} from '../../src/drivers/PostgresHelper';

// @verifies COND-4
describe('PostgresHelper', () => {
  describe('castToDatetime', () => {
    it('should convert Date to Date', () => {
      const date = new Date('2024-01-01');
      expect(castToDatetime(date)).toEqual(date);
    });

    it('should convert string to Date', () => {
      const result = castToDatetime('2024-01-01T12:00:00Z');
      expect(result).toBeInstanceOf(Date);
      expect(result?.getFullYear()).toBe(2024);
    });

    it('should convert number (timestamp) to Date', () => {
      const timestamp = 1704067200000; // 2024-01-01
      const result = castToDatetime(timestamp);
      expect(result).toBeInstanceOf(Date);
    });

    it('should return null for null/undefined', () => {
      expect(castToDatetime(null)).toBeNull();
      expect(castToDatetime(undefined)).toBeNull();
    });

    it('should return null for invalid date string', () => {
      expect(castToDatetime('invalid')).toBeNull();
    });
  });

  describe('castToBoolean', () => {
    it('should convert boolean to boolean', () => {
      expect(castToBoolean(true)).toBe(true);
      expect(castToBoolean(false)).toBe(false);
    });

    it('should convert string to boolean', () => {
      expect(castToBoolean('true')).toBe(true);
      expect(castToBoolean('TRUE')).toBe(true);
      expect(castToBoolean('t')).toBe(true);
      expect(castToBoolean('1')).toBe(true);
      expect(castToBoolean('false')).toBe(false);
      expect(castToBoolean('FALSE')).toBe(false);
      expect(castToBoolean('f')).toBe(false);
      expect(castToBoolean('0')).toBe(false);
    });

    it('should convert number to boolean', () => {
      expect(castToBoolean(1)).toBe(true);
      expect(castToBoolean(0)).toBe(false);
      expect(castToBoolean(-1)).toBe(true);
    });

    it('should return null for null/undefined', () => {
      expect(castToBoolean(null)).toBeNull();
      expect(castToBoolean(undefined)).toBeNull();
    });
  });

  describe('castToIntegerArray', () => {
    it('should convert array of numbers', () => {
      expect(castToIntegerArray([1, 2, 3])).toEqual([1, 2, 3]);
    });

    it('should convert array of strings', () => {
      expect(castToIntegerArray(['1', '2', '3'])).toEqual([1, 2, 3]);
    });

    it('should convert PostgreSQL array literal', () => {
      expect(castToIntegerArray('{1,2,3}')).toEqual([1, 2, 3]);
    });

    it('should return empty array for null/undefined', () => {
      expect(castToIntegerArray(null)).toEqual([]);
      expect(castToIntegerArray(undefined)).toEqual([]);
    });
  });

  describe('castToNumericArray', () => {
    it('should convert array with decimals', () => {
      expect(castToNumericArray([1.5, 2.5, 3.5])).toEqual([1.5, 2.5, 3.5]);
    });

    it('should handle null values', () => {
      expect(castToNumericArray([1, null, 3])).toEqual([1, null, 3]);
    });
  });

  describe('castToStringArray', () => {
    it('should convert array of strings', () => {
      expect(castToStringArray(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    });

    it('should convert PostgreSQL array literal', () => {
      expect(castToStringArray('{a,b,c}')).toEqual(['a', 'b', 'c']);
    });

    it('should handle quoted strings', () => {
      expect(castToStringArray('{"hello world","test"}')).toEqual(['hello world', 'test']);
    });
  });

  describe('castToJson', () => {
    it('should return object as-is', () => {
      const obj = { key: 'value' };
      expect(castToJson(obj)).toEqual(obj);
    });

    it('should return a JSON scalar as-is (pg has already decoded it)', () => {
      expect(castToJson('{"key":"value"}')).toBe('{"key":"value"}');
      expect(castToJson('abc')).toBe('abc');
      expect(castToJson(42)).toBe(42);
      expect(castToJson(false)).toBe(false);
    });

    it('should return null for null/undefined', () => {
      expect(castToJson(null)).toBeNull();
      expect(castToJson(undefined)).toBeNull();
    });
  });

  describe('pgArrayParse', () => {
    it('should parse simple array', () => {
      expect(pgArrayParse('{1,2,3}')).toEqual(['1', '2', '3']);
    });

    it('should parse quoted string array', () => {
      expect(pgArrayParse('{"hello","world"}')).toEqual(['hello', 'world']);
    });

    it('should parse array with escaped quotes', () => {
      expect(pgArrayParse('{"say \\"hello\\""}')).toEqual(['say "hello"']);
    });

    it('should parse empty array', () => {
      expect(pgArrayParse('{}')).toEqual([]);
    });

    it('should handle null/empty input', () => {
      expect(pgArrayParse('')).toEqual([]);
    });
  });

  describe('makeLikeString', () => {
    it('should add wildcards on both sides by default', () => {
      expect(makeLikeString('test')).toBe('%test%');
    });

    it('should add wildcard only at front', () => {
      expect(makeLikeString('test', true, false)).toBe('%test');
    });

    it('should add wildcard only at back', () => {
      expect(makeLikeString('test', false, true)).toBe('test%');
    });

    it('should escape special characters', () => {
      expect(makeLikeString('100%')).toBe('%100\\%%');
      expect(makeLikeString('test_value')).toBe('%test\\_value%');
    });
  });

  describe('castToBooleanArray', () => {
    it('should convert array of booleans', () => {
      expect(castToBooleanArray([true, false, true])).toEqual([true, false, true]);
    });

    it('should convert PostgreSQL array literal', () => {
      expect(castToBooleanArray('{t,f,t}')).toEqual([true, false, true]);
    });

    it('should handle null values', () => {
      expect(castToBooleanArray([true, null, false])).toEqual([true, null, false]);
    });

    it('should return empty array for null/undefined', () => {
      expect(castToBooleanArray(null)).toEqual([]);
      expect(castToBooleanArray(undefined)).toEqual([]);
    });
  });


  describe('Immediate value generators', () => {
    it('Now() should return NOW() SQL', () => {
      const now = Now();
      expect(now.value).toBe('NOW()');
    });

    it('Null() should return NULL SQL', () => {
      const nullVal = Null();
      expect(nullVal.value).toBe('NULL');
    });

    it('True() should return TRUE SQL', () => {
      const trueVal = True();
      expect(trueVal.value).toBe('TRUE');
    });

    it('False() should return FALSE SQL', () => {
      const falseVal = False();
      expect(falseVal.value).toBe('FALSE');
    });
  });

  describe('PostgreSQL array literal generators', () => {
    it('pgIntArray should generate integer array', () => {
      const result = pgIntArray([1, 2, 3]);
      expect(result.value).toBe('ARRAY[1,2,3]::INTEGER[]');
    });

    it('pgIntArray should handle empty array', () => {
      const result = pgIntArray([]);
      expect(result.value).toBe('ARRAY[]::INTEGER[]');
    });

    it('pgIntArray should support custom type', () => {
      const result = pgIntArray([1, 2], 'BIGINT');
      expect(result.value).toBe('ARRAY[1,2]::BIGINT[]');
    });

    it('pgStringArray should generate string array', () => {
      const result = pgStringArray(['a', 'b', 'c']);
      expect(result.value).toBe("ARRAY['a','b','c']::TEXT[]");
    });

    it('pgStringArray should escape single quotes', () => {
      const result = pgStringArray(["it's"]);
      expect(result.value).toBe("ARRAY['it''s']::TEXT[]");
    });

    it('pgStringArray should handle empty array', () => {
      const result = pgStringArray([]);
      expect(result.value).toBe('ARRAY[]::TEXT[]');
    });

  });

  describe('Time calculation helpers', () => {
    it('TimeAfter should generate interval', () => {
      const result = TimeAfter(5, 'minute');
      expect(result.value).toBe("NOW() + INTERVAL '5 minute'");
    });

    it('DayAfter should generate day interval', () => {
      const result = DayAfter(7);
      expect([result.func, result.values]).toEqual(['NOW() + ?::interval', ['7 day']]);
    });

    it('DayAfter should support custom interval', () => {
      const result = DayAfter(2, 'week');
      expect([result.func, result.values]).toEqual(['NOW() + ?::interval', ['2 week']]);
    });
  });

  describe('castToBoolean edge cases', () => {
    it('should return null for non-boolean strings', () => {
      expect(castToBoolean('yes')).toBeNull();
      expect(castToBoolean('no')).toBeNull();
    });
  });

  describe('castToNumericArray edge cases', () => {
    it('should convert PostgreSQL array literal with NULLs', () => {
      expect(castToNumericArray('{1.5,NULL,3.5}')).toEqual([1.5, null, 3.5]);
    });

    it('should return empty array for null/undefined', () => {
      expect(castToNumericArray(null)).toEqual([]);
      expect(castToNumericArray(undefined)).toEqual([]);
    });
  });

  describe('castToJson edge cases', () => {
    it('should return array as-is', () => {
      const arr = [1, 2, 3];
      expect(castToJson(arr)).toEqual(arr);
    });
  });
});

