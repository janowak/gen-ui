import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "fixture_note",
  description: "Show a note.",
  surfaces: ["part"],
  props: z.object({ text: z.string() }),
});
