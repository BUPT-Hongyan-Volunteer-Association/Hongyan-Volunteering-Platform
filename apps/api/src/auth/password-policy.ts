import { commonPasswords } from './common-passwords.js';

// 词表只保留已满足长度与字母数字要求的条目；再从中派生去掉尾随数字的词干，
// 用来识别 Password123 这类在常见词后加数字的变体。
const commonPasswordBases = new Set(
  [...commonPasswords].map(password => password.replace(/\d+$/, '')).filter(stem => stem.length >= 4),
);

export interface PasswordIdentity {
  username: string;
  display_name: string;
  student_no?: string | null;
}

export const weakPasswordMessage = '该密码过于常见或包含账号信息，请换一个更不易猜到的密码';

const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

// 常见替代符号还原后再查词表。
const substitutions: Record<string, string> = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i', '|': 'l',
};

function deLeet(value: string) {
  return Array.from(value, char => substitutions[char] ?? char).join('');
}

function isCommonPassword(password: string) {
  const variants = new Set<string>();
  for (const value of [password, password.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')]) {
    variants.add(value);
    variants.add(deLeet(value));
  }
  for (const variant of [...variants]) variants.add(variant.replace(/^[^a-z]+|[^a-z]+$/g, ''));
  for (const variant of [...variants]) variants.add(deLeet(variant));
  return [...variants].some(variant => commonPasswords.has(variant) || commonPasswordBases.has(variant));
}

const keyboardSequences = [
  'qwertyuiop', 'asdfghjkl', 'zxcvbnm',
  '1qaz', '2wsx', '3edc', '4rfv', '5tgb', '6yhn', '7ujm', '8ik,', '9ol.', '0p;/',
];

function longestRun(left: string, right: string) {
  let longest = 0;
  for (let i = 0; i < left.length; i++)
    for (let j = 0; j < right.length; j++) {
      let length = 0;
      while (i + length < left.length && j + length < right.length && left[i + length] === right[j + length]) length++;
      if (length > longest) longest = length;
    }
  return longest;
}

function longestStep(stream: string) {
  let longest = 0;
  for (let start = 0; start < stream.length; start++)
    for (const direction of [1, -1]) {
      let end = start + 1;
      while (end < stream.length && stream.charCodeAt(end) - stream.charCodeAt(end - 1) === direction) end++;
      longest = Math.max(longest, end - start);
    }
  return longest;
}

function isRepeatedBlock(password: string) {
  for (let size = 1; size <= password.length / 2; size++) {
    if (password.length % size !== 0) continue;
    let repeated = true;
    for (let i = size; i < password.length; i++)
      if (password[i] !== password[i % size]) {
        repeated = false;
        break;
      }
    if (repeated) return true;
  }
  return false;
}

function isSequenced(stream: string) {
  const collapsed = stream.replace(/(.)\1+/g, '$1');
  return collapsed.length >= 4 && longestStep(collapsed) === collapsed.length;
}

function isPredictable(password: string) {
  if (new Set(password).size <= 2 || isRepeatedBlock(password)) return true;
  const letters = password.replace(/[^a-z]/g, '');
  const digits = password.replace(/[^0-9]/g, '');
  if (isSequenced(letters) || isSequenced(digits)) return true;
  for (const stream of [password, letters, digits]) {
    for (const sequence of keyboardSequences) {
      const longest = Math.max(longestRun(stream, sequence), longestRun(stream, [...sequence].reverse().join('')));
      if (longest >= 4 && longest * 2 >= password.length) return true;
    }
  }
  return false;
}

function containsIdentity(password: string, identity: PasswordIdentity) {
  const compact = password.replace(/[^\p{L}\p{N}]+/gu, '');
  const terms = new Set<string>();
  for (const value of [identity.username, identity.student_no, identity.display_name]) {
    if (!value) continue;
    const normalized = normalize(value).trim();
    if (!normalized) continue;
    terms.add(normalized);
    terms.add(normalized.replace(/\s+/g, ''));
    for (const token of normalized.split(/[^\p{L}\p{N}]+/u)) terms.add(token);
    const digits = normalized.replace(/\D/g, '');
    if (digits.length >= 6) terms.add(digits.slice(-6));
  }
  for (const term of terms) {
    if (!term || term.length < (/^[\x00-\x7f]+$/.test(term) ? 4 : 2)) continue;
    if (password.includes(term) || compact.includes(term)) return true;
  }
  return false;
}

export function isWeakPassword(password: string, identity: PasswordIdentity) {
  const normalized = normalize(password);
  return isCommonPassword(normalized) || isPredictable(normalized) || containsIdentity(normalized, identity);
}

export function samePassword(current: string, next: string) {
  return normalize(current) === normalize(next);
}
