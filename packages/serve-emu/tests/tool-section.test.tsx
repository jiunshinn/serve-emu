import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolSection } from "../src/ui/components/tool-section";

/** The opening tag of the element with this id (attribute order agnostic). */
function bodyTag(markup: string, id: string): string {
  const tag = markup.match(new RegExp(`<[^>]*\\sid="${id}"[^>]*>`))?.[0];
  if (!tag) throw new Error(`no element with id ${id}`);
  return tag;
}

/** A boolean `hidden` attribute, not `aria-hidden` or a class name. */
const HIDDEN_ATTRIBUTE = /\shidden(?:=""|(?=[\s/>]))/;

describe("ToolSection", () => {
  test.each([
    { name: "collapsed", id: "network-tool", title: "Network", expanded: false },
    { name: "explicitly expanded", id: "location-tool", title: "Location", expanded: true },
  ])("$name panel code follows its disclosure control", ({ id, title, expanded }) => {
    let panelRenders = 0;
    const Probe = () => {
      panelRenders += 1;
      return <div>device-backed panel</div>;
    };

    const markup = renderToStaticMarkup(
      <ToolSection id={id} title={title} defaultExpanded={expanded}>
        <Probe />
      </ToolSection>,
    );

    expect(panelRenders).toBe(expanded ? 1 : 0);
    expect(markup).toContain(`aria-expanded="${expanded}"`);
    expect(markup).toContain(`aria-controls="${id}-body"`);
    expect(markup).toContain(`id="${id}-body"`);
    expect(markup.includes("device-backed panel")).toBe(expanded);
    const body = bodyTag(markup, `${id}-body`);
    if (expanded) expect(body).not.toMatch(HIDDEN_ATTRIBUTE);
    else expect(body).toMatch(HIDDEN_ATTRIBUTE);
  });
});
