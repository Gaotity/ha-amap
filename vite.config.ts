import { fileURLToPath } from "node:url";
import ts from "typescript";
import { defineConfig, transformWithEsbuild, type Plugin } from "vite";

function collapseCssText(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{;}])\s*/g, "$1")
    .replace(/([:,])\s+/g, "$1")
    .replace(/\s*!important/g, "!important")
    .replace(/\s*>\s*/g, ">")
    .replace(/;}/g, "}")
    .replace(/\b0\.(\d)/g, ".$1")
    .replace(/#([0-9a-fA-F])\1([0-9a-fA-F])\2([0-9a-fA-F])\3\b/g, "#$1$2$3");
}

function collapseHtmlText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s*\r?\n\s*</g, "><")
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/ {2,}/g, " ")
    .replace(/>\s+</g, "><")
    .replace(/>\s+$/g, ">")
    .replace(/^\s+</g, "<")
    .replace(/^\s+>/g, ">");
}

/**
 * Removes indentation and newlines inside Lit `css`, `html`, and `svg` templates,
 * and minifies the single bundled ESM chunk with esbuild.
 */
function compactLitEsmPlugin(): Plugin {
  return {
    name: "compact-lit-esm",
    apply: "build",
    enforce: "post",
    transform(code, id) {
      if (!id.endsWith(".ts") || id.includes("node_modules")) {
        return null;
      }
      if (!code.includes("css`") && !code.includes("html`") && !code.includes("svg`")) {
        return null;
      }

      const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.ES2022, true);
      const edits: Array<{ start: number; end: number; text: string }> = [];

      const visit = (node: ts.Node): void => {
        if (ts.isTaggedTemplateExpression(node)) {
          const tagName = node.tag.getText(sourceFile);
          if (tagName === "css" || tagName === "html" || tagName === "svg") {
            const collapse = tagName === "css" ? collapseCssText : collapseHtmlText;
            const tpl = node.template;
            if (ts.isNoSubstitutionTemplateLiteral(tpl)) {
              const rawInner = code.slice(tpl.getStart(sourceFile) + 1, tpl.getEnd() - 1);
              edits.push({
                start: tpl.getStart(sourceFile) + 1,
                end: tpl.getEnd() - 1,
                text: collapse(rawInner).trim(),
              });
            } else if (ts.isTemplateExpression(tpl)) {
              const headInner = code.slice(
                tpl.head.getStart(sourceFile) + 1,
                tpl.head.getEnd() - 2,
              );
              edits.push({
                start: tpl.head.getStart(sourceFile) + 1,
                end: tpl.head.getEnd() - 2,
                text: collapse(headInner).trimStart(),
              });
              for (let i = 0; i < tpl.templateSpans.length; i += 1) {
                const span = tpl.templateSpans[i]!;
                const lit = span.literal;
                const isLast = i === tpl.templateSpans.length - 1;
                const litInner = code.slice(
                  lit.getStart(sourceFile) + 1,
                  lit.getEnd() - (isLast ? 1 : 2),
                );
                edits.push({
                  start: lit.getStart(sourceFile) + 1,
                  end: lit.getEnd() - (isLast ? 1 : 2),
                  text: isLast ? collapse(litInner).trimEnd() : collapse(litInner),
                });
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sourceFile);
      if (edits.length === 0) {
        return null;
      }

      edits.sort((a, b) => b.start - a.start);
      let output = code;
      for (const edit of edits) {
        output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
      }
      return { code: output, map: null };
    },
    async generateBundle(_, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") {
          continue;
        }
        const result = await transformWithEsbuild(item.code, item.fileName, {
          minify: true,
          minifyWhitespace: true,
          minifyIdentifiers: true,
          minifySyntax: true,
          charset: "utf8",
          target: "es2022",
          format: "esm",
          legalComments: "none",
          sourcemap: false,
        });
        item.code = result.code;
      }
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [compactLitEsmPlugin()],
  ...(command === "build"
    ? {
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
        },
      }
    : {}),
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    cssCodeSplit: false,
    lib: {
      entry: fileURLToPath(new URL("src/index.ts", import.meta.url)),
      name: "HaAmap",
      formats: ["es"],
      fileName: () => "ha-amap.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
}));
