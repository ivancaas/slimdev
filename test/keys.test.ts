import { expect, test } from "bun:test";
import { adbKeyCommands, inputTextArg } from "../src/android";

test("a burst of characters is one input text, named keys are keyevents, in order", () => {
  expect(adbKeyCommands(["h", "i", " ", "x", "Enter", "Backspace", "o"])).toEqual([
    ["text", "'hi%sx'"], ["keyevent", "66"], ["keyevent", "67"], ["text", "'o'"],
  ]);
});

test("modifiers, function keys and non-ASCII are dropped", () => {
  expect(adbKeyCommands(["Shift", "A", "F1", "é", "Dead", "Meta"])).toEqual([["text", "'A'"]]);
});

test("a typed %s stays literal", () => {
  expect(adbKeyCommands(["5", "%", "s"])).toEqual([["text", "'5%'"], ["text", "'s'"]]);
});

test("input text is single-quoted for the device shell", () => {
  expect(inputTextArg(`it's $HOME; a"b`)).toBe(`'it'\\''s%s$HOME;%sa"b'`);
});
