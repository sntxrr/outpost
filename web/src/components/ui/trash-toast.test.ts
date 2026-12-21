import { describe, expect, it } from 'vitest';
import {
  formatBulkTrashToast,
  formatSeriesTrashToast,
  formatSingleTrashToast,
} from './trash-toast';

describe('formatSingleTrashToast', () => {
  it('formats a single item with straight double quotes and structured truncation parts', () => {
    expect(formatSingleTrashToast('Quarterly budget', 'note')).toEqual({
      message: 'Moved "Quarterly budget" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly budget',
        suffix: '" to Trash',
      },
    });
  });

  it('normalizes line breaks and surrounding whitespace in titles', () => {
    expect(formatSingleTrashToast('  Line one\r\nLine two  ', 'message')).toEqual({
      message: 'Moved "Line one Line two" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Line one Line two',
        suffix: '" to Trash',
      },
    });
  });

  it('falls back to singular count wording without titleParts when title is empty or blank', () => {
    expect(formatSingleTrashToast('', 'message')).toEqual({
      message: 'Moved 1 message to Trash',
    });
    expect(formatSingleTrashToast('   \t\n ', 'conversation')).toEqual({
      message: 'Moved 1 conversation to Trash',
    });
    expect(formatSingleTrashToast(undefined, 'event')).toEqual({
      message: 'Moved 1 event to Trash',
    });
    expect(formatSingleTrashToast(null)).toEqual({
      message: 'Moved 1 item to Trash',
    });
  });
});

describe('formatBulkTrashToast', () => {
  it('formats plural and singular bulk counts cleanly', () => {
    expect(formatBulkTrashToast(3, 'note')).toEqual({
      message: 'Moved 3 notes to Trash',
    });
    expect(formatBulkTrashToast(1, 'task')).toEqual({
      message: 'Moved 1 task to Trash',
    });
    expect(formatBulkTrashToast(2, 'contact')).toEqual({
      message: 'Moved 2 contacts to Trash',
    });
    expect(formatBulkTrashToast(2, 'item')).toEqual({
      message: 'Moved 2 items to Trash',
    });
    expect(formatBulkTrashToast(4, 'entry', 'entries')).toEqual({
      message: 'Moved 4 entries to Trash',
    });
  });
});

describe('formatSeriesTrashToast', () => {
  it('formats a Calendar series with straight double quotes and structured truncation parts', () => {
    expect(formatSeriesTrashToast('Weekly standup')).toEqual({
      message: 'Moved "Weekly standup" series to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Weekly standup',
        suffix: '" series to Trash',
      },
    });
  });

  it('normalizes whitespace and falls back cleanly when series title is blank', () => {
    expect(formatSeriesTrashToast('  Daily\nSync  ')).toEqual({
      message: 'Moved "Daily Sync" series to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Daily Sync',
        suffix: '" series to Trash',
      },
    });
    expect(formatSeriesTrashToast('   ')).toEqual({
      message: 'Moved series to Trash',
    });
    expect(formatSeriesTrashToast(undefined)).toEqual({
      message: 'Moved series to Trash',
    });
  });
});
