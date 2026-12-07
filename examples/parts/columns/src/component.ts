import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "columns",
  title: "Columns",
  description: "Lays its children out side by side in equal columns, wrapping on narrow screens. Use it for a row of stats or cards.",
  surfaces: ["part"],
  children: true,
  props: z.object({
    min: z.number().int().min(80).max(480).optional().describe("Narrowest a column gets before wrapping, in px. Default 160."),
  }),
});
