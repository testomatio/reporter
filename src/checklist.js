import fs from 'fs';
import { STATUS } from './constants.js';

/**
 * A checklist is a list of test titles with a status, reported without test cases behind them.
 *
 * @typedef {Object} ChecklistItem
 * @property {string} title
 * @property {'passed' | 'failed' | 'skipped'} status
 * @property {string} [message]
 * @property {string} [suite_title]
 */

// an item which was not checked yet has no status of its own, so it is reported as skipped
const PENDING = STATUS.SKIPPED;

const MARKERS = {
  x: STATUS.PASSED,
  X: STATUS.PASSED,
  '!': STATUS.FAILED,
  '-': STATUS.SKIPPED,
  ' ': PENDING,
  '': PENDING,
};

/**
 * Collects checklist items from command line options in the order they were passed:
 * a status option starts a new item, --message and --suite refer to their position.
 */
class ChecklistBuilder {
  constructor() {
    /** @type {ChecklistItem[]} */
    this.items = [];
    this.suite = undefined;
  }

  /**
   * @param {'passed' | 'failed' | 'skipped' | 'pending'} status
   * @param {string} title
   */
  add(status, title) {
    title = (title || '').trim();
    if (!title) throw new Error('Checklist item title can not be empty');

    const itemStatus = /** @type {ChecklistItem['status']} */ (status === 'pending' ? PENDING : status);
    /** @type {ChecklistItem} */
    const item = { title, status: itemStatus };
    if (this.suite) item.suite_title = this.suite;
    this.items.push(item);
  }

  /**
   * Attaches a message to the item passed right before it
   * @param {string} message
   */
  message(message) {
    const item = this.items[this.items.length - 1];
    if (!item) throw new Error('--message must follow an item (--passed, --failed, --skipped or --test)');
    item.message = item.message ? `${item.message}\n${message}` : message;
  }

  /**
   * Sets the suite for the items passed after it
   * @param {string} title
   */
  setSuite(title) {
    this.suite = (title || '').trim() || undefined;
  }
}

/**
 * Parses a Markdown checklist:
 *
 *   ## Suite title
 *   - [x] passed item
 *   - [!] failed item
 *     indented lines are the message of the item above
 *   - [-] skipped item
 *   - [ ] item which was not checked yet
 *
 * @param {string} content
 * @returns {ChecklistItem[]}
 */
function parseChecklist(content) {
  const builder = new ChecklistBuilder();

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;

    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      builder.setSuite(heading[1]);
      continue;
    }

    const item = line.match(/^\s*[-*+]\s+\[(.?)\]\s+(.*)$/);
    if (item) {
      const status = MARKERS[item[1]];
      if (!status) {
        throw new Error(`Unknown checklist marker "[${item[1]}]" in line: ${line.trim()}. Use [x], [!], [-] or [ ]`);
      }
      builder.add(status, item[2]);
      continue;
    }

    // an indented line belongs to the item above it
    if (/^\s/.test(line) && builder.items.length) builder.message(line.trim());
  }

  return builder.items;
}

/**
 * Reads a Markdown checklist from a file, or from stdin when the path is "-"
 *
 * @param {string} file
 * @returns {ChecklistItem[]}
 */
function readChecklist(file) {
  return parseChecklist(fs.readFileSync(file === '-' ? 0 : file, 'utf8'));
}

export { ChecklistBuilder, parseChecklist, readChecklist };
