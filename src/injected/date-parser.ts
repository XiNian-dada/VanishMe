// 按 V8 日期解析器（src/date/dateparser-inl.h）的规则，判断 Date.parse 的输入是否自带时区

const MONTH_PREFIXES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const ZONE_KEYWORDS = ['ut', 'utc', 'z', 'gmt', 'cdt', 'cst', 'edt', 'est', 'mdt', 'mst', 'pdt', 'pst'];
// V8 的 IsWhiteSpace，不含行终止符
const isWhiteSpace = (c: number) => c === 0x09 || c === 0x0b || c === 0x0c || c === 0x20 || c === 0xa0 || c === 0x1680
  || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;

// 完整的 ES5 ISO 格式。月、日在合法范围内时 V8 不会退回旧式解析：
// 纯日期或带 Z/偏移为自带时区，带时间不带时区为本地时间（第 1 组为时间，第 2 组为时区）
const ISO_FORMAT = /^(?!-000000)(?:[+-]\d{6}|\d{4})(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

interface DateToken {
  kind: 'number' | 'symbol' | 'word' | 'space' | 'other' | 'end';
  // number：数值（最多 9 位有效数字）；symbol：符号；word：month / ampm / zone / t，其余为空串
  value: any;
  length: number;
}

// 词法：数字、符号 : - + . )、单词（码元 ≥ 'A' 且不是空白）、空白、括号注释，NUL 视为结尾。
// 同时返回供末尾追加时区后重新解析的正文：截到 NUL 为止，注释换成同为未知记号的逗号
function tokenizeDateString(text: string): { tokens: DateToken[]; body: string } {
  const tokens: DateToken[] = [];
  const code = (index: number) => index < text.length ? text.charCodeAt(index) : 0;
  const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
  const isWordChar = (c: number) => c >= 0x41 && !isWhiteSpace(c);
  let body = '';
  let copied = 0;
  let i = 0;
  while (code(i) !== 0) {
    const start = i;
    const c = code(i);
    if (isDigit(c)) {
      let value = 0;
      let digits = 0;
      while (code(i) === 0x30) i++;
      for (; isDigit(code(i)); i++, digits++) {
        if (digits < 9) value = value * 10 + code(i) - 0x30;
      }
      tokens.push({ kind: 'number', value, length: i - start });
    } else if (':-+.)'.includes(text[i])) {
      i++;
      tokens.push({ kind: 'symbol', value: text[start], length: 1 });
    } else if (isWordChar(c)) {
      while (isWordChar(code(i))) i++;
      // 只比较前 3 个字符（ASCII 小写）；只有月份允许更长的单词
      let prefix = '';
      for (let k = start; k < Math.min(i, start + 3); k++) prefix += String.fromCharCode(code(k) | 0x20);
      const length = i - start;
      const keyword = MONTH_PREFIXES.includes(prefix) ? 'month'
        : length > 3 ? ''
        : prefix === 'am' || prefix === 'pm' ? 'ampm'
        : ZONE_KEYWORDS.includes(prefix) ? 'zone'
        : prefix === 't' ? 't' : '';
      tokens.push({ kind: 'word', value: keyword, length });
    } else if (c === 0x28) {
      let balance = 0;
      do {
        if (code(i) === 0x29) balance--;
        else if (code(i) === 0x28) balance++;
        i++;
      } while (balance > 0 && code(i) !== 0);
      tokens.push({ kind: 'other', value: '', length: i - start });
      body += `${text.slice(copied, start)},`;
      copied = i;
    } else {
      i++;
      const space = isWhiteSpace(c) || c === 0x0a || c === 0x0d;
      tokens.push({ kind: space ? 'space' : 'other', value: '', length: 1 });
    }
  }
  tokens.push({ kind: 'end', value: '', length: 0 });
  return { tokens, body: body + text.slice(copied, i) };
}

// 自带时区的情形：ISO 纯日期（按 UTC）、ISO 时间之后的 Z 或偏移、读到数字之后的时区缩写、
// 时间之后的 +/- 偏移。对非法输入的判断没有意义，由调用方结合原生解析结果处理
function hasExplicitZone(tokens: DateToken[]): boolean {
  let pos = 0;
  const peek = () => tokens[Math.min(pos, tokens.length - 1)];
  const next = () => tokens[Math.min(pos++, tokens.length - 1)];
  const isNumber = (token: DateToken, length: number) => token.kind === 'number' && token.length === length;
  const isSymbol = (token: DateToken, symbol: string) => token.kind === 'symbol' && token.value === symbol;
  const isSign = (token: DateToken) => isSymbol(token, '+') || isSymbol(token, '-');
  const isZoneWord = (token: DateToken) => token.kind === 'word' && token.value === 'zone';
  const skipSymbol = (symbol: string) => isSymbol(peek(), symbol) && pos++ >= 0;

  // ES5 ISO 格式 [+-yy]yyyy[-MM[-DD]][THH:mm[:ss[.sss]][Z|±hh:mm]]，不符合时余下部分按旧式格式解析
  let token: DateToken;
  let hasReadNumber = false;
  iso: {
    if (isSign(peek())) {
      token = next();
      if (!isNumber(peek(), 6)) break iso;
      if (next().value === 0 && token.value === '-') break iso;
    } else if (!isNumber(peek(), 4)) {
      token = next();
      break iso;
    } else {
      next();
    }
    hasReadNumber = true;
    if (skipSymbol('-')) {
      token = next();
      if (!isNumber(token, 2) || token.value < 1 || token.value > 12) break iso;
      if (skipSymbol('-')) {
        token = next();
        if (!isNumber(token, 2) || token.value < 1 || token.value > 31) break iso;
      }
    }
    if (peek().kind === 'word' && peek().value === 't') return tokens.slice(pos).some(t => isSign(t) || isZoneWord(t));
    if (peek().kind === 'end') return true;
    token = next();
  }

  // 旧式格式。读到时区之前，时区相关的状态都为空，只需跟踪时间读到了第几项
  let timeIndex = 0;
  const timeExpecting = (n: number) => timeIndex === 1 || timeIndex === 2 ? n <= 59 : timeIndex === 3 && n <= 999;
  for (; token.kind !== 'end'; token = next()) {
    if (token.kind === 'number') {
      hasReadNumber = true;
      if (skipSymbol(':')) {
        if (skipSymbol(':')) {
          timeIndex += 2;
        } else {
          timeIndex++;
          skipSymbol('.');
        }
      } else if (skipSymbol('.') && timeExpecting(token.value)) {
        next();
        timeIndex = 4;
      } else if (timeExpecting(token.value)) {
        timeIndex = 4;
      } else {
        skipSymbol('-');
      }
    } else if (token.kind === 'word') {
      if (isZoneWord(token) && hasReadNumber) return true;
      if (token.value === 'month') skipSymbol('-');
    } else if (isSign(token) && timeIndex > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 字符串按本地时间解析时，返回可在末尾追加时区后重新解析的正文；
 * 自带时区（包括按 UTC 解释的 ISO 纯日期）时返回 null。
 */
export function localDateBody(text: string): string | null {
  const iso = ISO_FORMAT.exec(text);
  if (iso) return iso[1] && !iso[2] ? text : null;
  const { tokens, body } = tokenizeDateString(text);
  return hasExplicitZone(tokens) ? null : body;
}
