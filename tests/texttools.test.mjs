// Text tools (web/texttools.js): the counting, case and clean-up functions, in Node.
// Run: node tests/texttools.test.mjs
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, "..", "web", "texttools.js"), "utf8");
const win = {};
vm.runInNewContext(code, { window: win, Intl, console });          // no document: only the text functions are made
const TT = win.TEXTTOOLS;
let fails = 0;
const ok = (c, m) => { console.log((c ? "  ok   " : "  FAIL ") + m); if (!c) fails++; };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m + (JSON.stringify(a) === JSON.stringify(b) ? "" : `  got ${JSON.stringify(a)}, wanted ${JSON.stringify(b)}`));

// ---------------------------------------------------------------- counting
{
  const text = "Hello world. How are you?\n\nA new paragraph — with a dash, a well-known word and don't.";
  const s = TT.stats(text, "en");
  eq(s.words, 16, "words: a lone dash is not a word, well-known and don't are one each");
  eq(s.sentences, 3, "sentences: 3");
  eq(s.paragraphs, 2, "paragraphs: 2");
  eq(s.chars, text.length, "characters (a line break counts as one)");
  eq(s.charsNoSpaces, text.replace(/\s/g, "").length, "characters without spaces");
  eq(s.readSeconds, Math.round((16 / 238) * 60), "reading time from 238 words a minute");
  eq(s.speakSeconds, Math.round((16 / 150) * 60), "speaking time from 150 words a minute");
}
eq(TT.stats("", "en").words, 0, "empty text: 0 words");
eq([TT.stats("   \n\n  ", "en").words, TT.stats("   \n\n  ", "en").paragraphs, TT.stats("   \n\n  ", "en").sentences], [0, 0, 0], "blank text: no words, paragraphs or sentences");
eq(TT.stats("one\r\ntwo\rthree", "en").words, 3, "Windows and old Mac line breaks are line breaks");
eq(TT.stats("😀 👨‍👩‍👧 é", "en").chars, 3 + 2, "an emoji, a family emoji and an accented letter count once each (spaces included)");
eq(TT.stats("日本語のテキストです。これは二つ目の文です。", "ja").words > 3, true, "Japanese is cut into words by the browser (not one word)");
eq(TT.stats("日本語のテキストです。これは二つ目の文です。", "ja").sentences, 2, "Japanese sentences end at 。");
eq(TT.words("It's 3.5 times — OK? (yes) e-mail", "en"), ["It's", "3.5", "times", "OK", "yes", "e-mail"], "words: punctuation around a word is dropped, inside it is kept");
eq(TT.topWords("apple banana apple cherry banana apple the the the the", "en"), [["apple", 3], ["banana", 2]], "most used words: 4+ letters, used twice or more, most used first");
eq(TT.occurrences("Cat, cat. Concat! the CAT's tail; cat\ncat", "cat"), 5, "occurrences: not inside another word, capitals ignored, line breaks are spaces ('CAT's' counts)");
eq(TT.occurrences("a b c a  b", "a b"), 2, "occurrences of a phrase (several spaces match)");
eq(TT.occurrences("é e", "e"), 1, "occurrences: 'é' is not 'e'");
eq(TT.occurrences("1+1=2", "1+1"), 1, "occurrences: a phrase with regex characters");
eq(TT.occurrences("anything", ""), 0, "occurrences of nothing: 0");

// ---------------------------------------------------------------- case
const C = TT.cases;
eq(C.upper("Straße é"), "STRASSE É", "UPPERCASE");
eq(C.lower("HeLLo ÉCOLE"), "hello école", "lowercase");
eq(C.title("the QUICK brown-fox's don't 3rd (best) o'neil"), "The Quick Brown-Fox's Don't 3rd (Best) O'neil", "Title Case: hyphen starts a word, apostrophe does not, digits keep their word");
eq(C.title("élan vital\nsecond line"), "Élan Vital\nSecond Line", "Title Case: accents and lines");
eq(C.sentence("hELLO there. how are you? FINE!  yes\nnew line. e.g. this. 3.5 apples. “quoted” start"), "Hello there. How are you? Fine!  Yes\nNew line. E.g. This. 3.5 apples. “Quoted” start", "Sentence case (a dot followed by a space ends a sentence, 3.5 and e.g. do not break inside)");
eq(C.sentence("Look at the U.S.A. today"), "Look at the u.s.a. Today", "Sentence case: the dots inside an abbreviation do not start a sentence (the last one, before a space, does)");
eq(C.camel("hello big_world-HTTPServer Now"), "helloBigWorldHttpserverNow", "camelCase from words, snake and kebab");
eq(C.camel("Hello World"), "helloWorld", "camelCase");
eq(C.pascal("hello big_world"), "HelloBigWorld", "PascalCase");
eq(C.snake("Hello World, helloWorld"), "hello_world_hello_world", "snake_case (a camel hump is a word break)");
eq(C.kebab("Hello World\nSecond Line"), "hello-world\nsecond-line", "kebab-case works line by line");
eq(C.constant("max retry count"), "MAX_RETRY_COUNT", "CONSTANT_CASE");
eq(C.snake("été caché 2 fois"), "été_caché_2_fois", "snake_case keeps accents and numbers");

// ---------------------------------------------------------------- clean up
const none = { invisible: false, quotes: false, hyphens: false, join: false, oneLine: false, spaces: false, trim: false, blank: "" };
const cl = (s, o) => TT.clean(s, { ...none, ...o });
eq(cl("a\u200Bb\u00ADc\uFEFFd", { invisible: true }), "abcd", "invisible characters removed");
eq(cl("‘a’ “b” „c“", { quotes: true }), `'a' "b" "c"`, "curly quotes straightened");
eq(cl("exam-\nple and well-\nKnown", { hyphens: true }), "example and well-\nKnown", "a word split by a hyphen is joined (only when the next line starts in lower case)");
eq(cl("Line one\nline two\n\nNew paragraph\nsecond line  \n   \nThird", { join: true }), "Line one line two\n\nNew paragraph second line  \n\nThird", "lines of a paragraph joined, paragraphs kept (a line of blanks is an empty line)");
eq(cl("a\n\n\nb", { join: true }), "a\n\n\nb", "joining lines leaves the empty lines alone");
eq(cl(" a \n b\t\t c\u00A0 d ", { oneLine: true }), " a b c d ", "everything on one line");
eq(cl("a   b\t\tc\u00A0\u00A0d", { spaces: true }), "a b c d", "several spaces, tabs and non-breaking spaces become one space");
eq(cl("  a  \n\t b \t\n", { trim: true }), "a\nb", "spaces at the start and end of lines removed (and of the text)");
eq(cl("a\n\n\n\nb\n\nc", { blank: "one" }), "a\n\nb\n\nc", "empty lines: keep one between paragraphs");
eq(cl("a\n\n\n\nb\n\nc", { blank: "none" }), "a\nb\nc", "empty lines: remove them all");
eq(cl("a\r\n\r\nb", {}), "a\n\nb", "Windows line breaks become \\n");
eq(TT.clean("  Hello   world \n\n\n\n  next\u200B  ", { invisible: true, spaces: true, trim: true, blank: "one" }), "Hello world\n\nnext", "the default clean-up");

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
