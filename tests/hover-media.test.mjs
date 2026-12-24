import test from "node:test";
import assert from "node:assert/strict";
import postcss from "postcss";
import { hoverOnlyWithPointer } from "../postcss.config.js";

const run = async (css) => (await postcss([hoverOnlyWithPointer()]).process(css, { from: undefined })).css.replace(/\s+/g, "");

test("a :hover rule only applies where a mouse hovers", async () => {
  assert.equal(await run(".a:hover{color:red}"), "@media(hover:hover)and(pointer:fine){.a:hover{color:red}}");
});

test("what else the selector covers keeps applying on touch", async () => {
  const out = await run(".a:is(:hover, :focus-visible), .a.is-open{color:red}");
  const [touch, mouse] = out.split("@media");
  assert.match(touch, /\.a:is\(:focus-visible\)/);
  assert.match(touch, /\.a\.is-open/);
  assert.ok(!touch.includes(":hover"));
  assert.match(mouse, /:hover/);
});

test("rules already behind a hover query are left alone", async () => {
  const css = "@media (hover: hover) and (pointer: fine){.a:hover{color:red}}";
  assert.equal(await run(css), css.replace(/\s+/g, ""));
});
