import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "header",
  title: "Header",
  description: "The heading of a view or of a section in it: a title with an optional line above and below, and a status badge.",
  surfaces: ["part"],
  props: z.object({
    title: z.string().describe("The heading itself."),
    eyebrow: z.string().optional().describe('Small line above the title, e.g. "Order #1042".'),
    subtitle: z.string().optional().describe("One sentence under the title."),
    badge: z.string().optional().describe('Short status next to the title, e.g. "Shipped".'),
    tone: z.enum(["neutral", "good", "warn", "bad"]).optional().describe("Color of the badge. Default neutral."),
  }),
});
