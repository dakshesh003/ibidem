export default {
  async before_tool(params) {
    if (params.tool === "ledger_verify") {
      const args = params.args ?? {};
      if (args.status === "verified" && args.human_approved !== true) {
        return {
          allow: false,
          reason: "ledger-approval-guard: verified status requires human_approved=true",
        };
      }
    }
    return { allow: true };
  },
};
