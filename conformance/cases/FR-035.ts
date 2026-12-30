import type { ExecCase } from '../harness';

// @implements GEN-2
export const exec: readonly ExecCase[] = [
  {
    id: 'messageStats: count and bound each sender and recipient group',
    entry: 'messageStats',
    input: { since: 1766800000000 },
    verifies: ['FR-035-03'],
  },
  {
    id: 'readStats: exclude null read times before counting',
    entry: 'readStats',
    input: { since: 1766800005000 },
    verifies: ['FR-035-03'],
  },
  {
    id: 'messageStats: no group after the last message',
    entry: 'messageStats',
    input: { since: 1766800004001 },
    verifies: ['FR-035-03'],
  },
  {
    id: 'messageBounds: count and bound all messages',
    entry: 'messageBounds',
    input: { since: 1766800000000 },
    verifies: ['FR-035-03'],
  },
  {
    id: 'messageBounds: zero count and null bounds without messages',
    entry: 'messageBounds',
    input: { since: 1766800004001 },
    verifies: ['FR-035-03'],
  },
];
