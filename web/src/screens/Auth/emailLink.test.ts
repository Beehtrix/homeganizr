import { newPasswordProblem, readToken } from "./emailLink";

test("a token is read from the fragment only when there is exactly one, within 256 characters", () => {
  expect(readToken("#token=abc")).toBe("abc");
  expect(readToken("#token=abc&token=def")).toBeNull();
  expect(readToken("#other=abc")).toBeNull();
  expect(readToken(`#token=${"a".repeat(256)}`)).not.toBeNull();
  expect(readToken(`#token=${"a".repeat(257)}`)).toBeNull();
});

test("a new password is checked as characters, not bytes", () => {
  expect(newPasswordProblem("😀".repeat(9))).toBe("passwordShort");
  expect(newPasswordProblem("😀".repeat(10))).toBeNull();
  expect(newPasswordProblem("a".repeat(257))).toBe("passwordLong");
});
