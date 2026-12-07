import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "accordion",
  title: "Accordion",
  description:
    "Collapsible sections, one open at a time. Section i shows child i when open, so give it exactly one child per section. Use it for details the user may skip.",
  surfaces: ["part"],
  children: true,
  props: z.object({
    sections: z
      .array(
        z.object({
          title: z.string().describe("The section's heading, always visible."),
          hint: z.string().optional().describe('Short text at the right of the heading, e.g. "3 items".'),
        }),
      )
      .min(1)
      .max(12),
    open: z.number().int().min(0).optional().describe("Index of the section open at first. Default 0."),
  }),
});
