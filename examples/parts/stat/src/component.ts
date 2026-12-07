import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "stat",
  title: "Stat",
  description: "One figure with its label, and how it moved. Put several in `columns` for a row of key numbers.",
  surfaces: ["part"],
  props: z.object({
    label: z.string().describe('What the figure is, e.g. "Open orders".'),
    value: z.string().describe('The figure, formatted for reading, e.g. "1,204" or "€ 18.4k".'),
    change: z.string().optional().describe('How it moved, e.g. "+12% vs last week".'),
    trend: z.enum(["up", "down", "flat"]).optional().describe("Direction of the change; colors it. Default flat."),
  }),
});
