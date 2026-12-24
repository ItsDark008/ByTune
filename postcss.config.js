import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";

/**
 * iPhone and iPad fake a hover on tap and leave it on. Every :hover rule (index.css and the rest) only
 * applies where a mouse really hovers; what else its selector covers (:focus-visible, .is-open…) keeps
 * applying everywhere. Tailwind's own hover: classes get the same from hoverOnlyWhenSupported.
 */
const HOVER_MEDIA = "(hover: hover) and (pointer: fine)";
const withoutHover = (selector) =>
  selector
    .replace(/:hover\s*,\s*/g, "")
    .replace(/,\s*:hover(?=\s*\))/g, "");

export const hoverOnlyWithPointer = () => ({
  postcssPlugin: "hover-only-with-pointer",
  OnceExit(root, { AtRule }) {
    root.walkRules(/:hover/, (rule) => {
      for (let p = rule.parent; p; p = p.parent) {
        if (p.type === "atrule" && p.name === "media" && /hover:\s*hover/.test(p.params)) return;
      }
      const rest = rule.selectors.map(withoutHover).filter((s) => !s.includes(":hover"));
      if (rest.length) rule.before(rule.clone({ selectors: rest }));
      const media = new AtRule({ name: "media", params: HOVER_MEDIA, source: rule.source });
      rule.replaceWith(media);
      media.append(rule);
    });
  },
});
hoverOnlyWithPointer.postcss = true;

export default {
  plugins: [tailwindcss, autoprefixer, hoverOnlyWithPointer],
};
