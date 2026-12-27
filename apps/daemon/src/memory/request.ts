// Whether a message is itself the user's go-ahead to save a memory (PRODUCT 3.4). Deliberately
// narrow: whatever is not plainly a request to remember goes through the approval gate as usual.

/** Longer messages often carry pasted text, whose "remember this" is not the user's. */
const MESSAGE_MAX = 500;
const ASKS =
  /记住|记下|记一下|记到记忆|存(?:到|进|入)记忆|\bremember\s+(?:that|this|to|my|i\b|we\b)|\bsave\s+(?:this|that|it)\s+to\s+memory/i;
const NOT_ASKING =
  /(?:不用|不要|不必|无需|别|没|不)(?:再|帮我|给我)?\s*(?:记住|记下|记一下)|(?:记住|记下)了?(?:吗|么|没|哪些|什么|多少)|\b(?:don['’]?t|do not|did|do|can|could)\s+(?:you\s+)?remember/i;

export function asksToRemember(message: string): boolean {
  const text = message.trim();
  return text.length <= MESSAGE_MAX && ASKS.test(text) && !NOT_ASKING.test(text);
}
