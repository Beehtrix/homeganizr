import js from "@eslint/js";
import globals from "globals";
import i18next from "eslint-plugin-i18next";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules", "src/api/gen", "screenshots", "test-results", "playwright-report"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { "react-hooks": reactHooks },
    rules: reactHooks.configs.recommended.rules,
  },
  {
    // Everything a person reads goes through i18next. In JSX, a literal string is an error: as text, and in the
    // attributes that carry text (the allow-list below: anything else, like className or variant, is not language).
    // Not language, and allowed: the product name, the pixel-art marks in the Logo, the back arrow and dialog dots.
    // Tests may write literal text.
    files: ["src/**/*.tsx"],
    ignores: ["src/**/*.test.tsx"],
    plugins: { i18next },
    rules: {
      "i18next/no-literal-string": [
        "error",
        {
          framework: "react",
          mode: "jsx-only",
          "should-validate-template": true,
          "jsx-components": { exclude: ["Trans"] },
          "jsx-attributes": {
            // Every attribute is checked, except these, which are never language: styling, identity, routing,
            // state and kind switches (variant-like enums), test hooks and the aria attributes that point or toggle.
            // A new attribute that carries text (message, caption, tooltip...) is therefore checked without being listed.
            exclude: [
              "className",
              "style",
              "key",
              "ref",
              "id",
              "name",
              "type",
              "role",
              "as",
              "variant",
              "look",
              "tint",
              "size",
              "color",
              "kind",
              "status",
              "to",
              "href",
              "path",
              "value",
              "tokens",
              "src",
              "iconPath",
              "autoComplete",
              "autoCapitalize",
              "previewState",
              "data-.*",
              ".*(Id|Ids|Ref|ClassName)",
              "aria-(current|controls|labelledby|describedby|owns|activedescendant|expanded|haspopup|hidden|live|atomic|relevant|busy|pressed|selected|checked|disabled|modal|orientation|sort|level)",
            ],
          },
          // In an object inside JSX, these keys hold values and roles, never text (the label next to them is checked).
          "object-properties": { exclude: ["[A-Z_-]+", "value", "role"] },
          words: {
            exclude: [
              "[0-9!-/:-@\\[-`{-~]+", // digits and ASCII punctuation
              "Homeganizr",
              "HOME",
              "GANIZR",
              "◄",
              "[■ ]+",
              /^\p{Emoji}+$/u,
            ],
          },
        },
      ],
    },
  },
  {
    // The literal-text rule above reads JSX only: the plugin's "all" mode flags every string in a .ts file (keys,
    // enum values, event names, locale codes), which cannot be tuned into a useful rule. So in .ts and .tsx, outside
    // JSX, the places text reaches a person are named: the page title, text set on an element, and the browser's dialogs.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/*.test.{ts,tsx}", "src/api/gen/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "AssignmentExpression[left.property.name=/^(title|textContent|innerText|ariaLabel|placeholder)$/][right.type=/^(Literal|TemplateLiteral)$/]",
          message: "Text a person reads goes through t(): write the text in en.json.",
        },
        {
          selector:
            "CallExpression[callee.name=/^(alert|confirm|prompt)$/][arguments.0.type=/^(Literal|TemplateLiteral)$/]",
          message: "Text a person reads goes through t(): write the text in en.json.",
        },
        {
          selector:
            "CallExpression[callee.property.name=/^(setAttribute)$/][arguments.0.value=/^(title|alt|placeholder|aria-label|aria-description)$/][arguments.1.type=/^(Literal|TemplateLiteral)$/]",
          message: "Text a person reads goes through t(): write the text in en.json.",
        },
      ],
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { ...globals.node, document: "readonly" } },
  },
);
