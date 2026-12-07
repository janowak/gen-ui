import { defineComponent, z } from "@app-mcp/kit";

export default defineComponent({
  name: "key_values",
  title: "Key-value list",
  description: "A list of labelled facts, one per row. Use it for the details of one thing: an order, a customer, a shipment.",
  surfaces: ["part"],
  props: z.object({
    items: z
      .array(z.object({ label: z.string(), value: z.string() }))
      .min(1)
      .max(30)
      .describe("The rows, in order."),
  }),
});
