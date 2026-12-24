import type { Element, Root } from "hast";

function isProjectRelative(href: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href);
}

function isProjectReference(href: string): boolean {
  return isProjectRelative(href) || /^(?:canvas|node|project):/i.test(href) ||
    /^#(?:(?:canvas|node)[:=-])?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(href);
}

function canvasReferencePlugin({ targets, prepare, neutral }: { targets: string[]; prepare: boolean; neutral: boolean }) {
  const placeholders = new Map(targets.map((target, index) =>
    [target, `https://opendirector.invalid/canvas-reference/${index}`]));
  const originals = new Map(Array.from(placeholders, ([target, placeholder]) => [placeholder, target]));
  return (tree: Root) => {
    const visit = (parent: Root | Element) => {
      for (let index = 0; index < parent.children.length; index += 1) {
        const child = parent.children[index];
        if (child.type !== "element") continue;
        if (child.tagName === "a") {
          const href = String(child.properties.href);
          if (prepare && placeholders.has(href)) {
            child.properties.href = placeholders.get(href);
          } else if (prepare && neutral && isProjectReference(href)) {
            parent.children.splice(index, 1, ...child.children);
            index -= 1;
            continue;
          } else if (!prepare && originals.has(href)) {
            child.tagName = "canvas-reference";
            child.properties.href = originals.get(href);
          }
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

export function prepareCanvasReferences(options: { targets: string[]; neutral?: boolean }) {
  return canvasReferencePlugin({ ...options, prepare: true, neutral: options.neutral ?? false });
}

export function renderCanvasReferences(options: { targets: string[] }) {
  return canvasReferencePlugin({ ...options, prepare: false, neutral: false });
}
