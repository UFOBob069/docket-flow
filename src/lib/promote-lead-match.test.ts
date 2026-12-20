import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { choosePromoteLeadMatch, type PromoteLead } from "./promote-lead-match";

function lead(partial: Partial<PromoteLead> & Pick<PromoteLead, "id" | "name">): PromoteLead {
  return {
    phone: "",
    intakeCallId: null,
    caseId: null,
    caseNumber: null,
    signed: true,
    signedOn: "2026-12-11",
    status: "Signed",
    ...partial,
  };
}

describe("choosePromoteLeadMatch", () => {
  it("uses the lead already tied to the intake", () => {
    const match = choosePromoteLeadMatch({
      callId: "form:adriana",
      phone: "+15125550147",
      leads: [
        lead({
          id: "adriana",
          name: "Adriana Xochitl Fernandez Marquez",
          phone: "+15125550147",
          intakeCallId: "form:adriana",
        }),
        lead({ id: "other", name: "Other", phone: "+15125550147" }),
      ],
    });
    assert.equal(match.kind, "matched");
    if (match.kind === "matched") {
      assert.equal(match.lead.id, "adriana");
      assert.equal(match.reason, "intake");
    }
  });

  it("uses a unique phone when the lead is not tied to the intake", () => {
    const match = choosePromoteLeadMatch({
      callId: "call-jesus",
      phone: "+15125550143",
      leads: [
        lead({
          id: "jesus",
          name: "Jesus Francisco Amaya Rodriguez individually and A/N/F Matthew Amaya Garcia",
          phone: "+15125550143",
        }),
      ],
    });
    assert.equal(match.kind, "matched");
    if (match.kind === "matched") {
      assert.equal(match.lead.id, "jesus");
      assert.equal(match.reason, "phone");
    }
  });

  it("asks for a pick when two open leads share the phone", () => {
    const match = choosePromoteLeadMatch({
      callId: "call-1",
      phone: "5125550100",
      leads: [
        lead({ id: "a", name: "Parent", phone: "+15125550100" }),
        lead({ id: "b", name: "Child", phone: "5125550100" }),
      ],
    });
    assert.equal(match.kind, "choose");
    if (match.kind === "choose") assert.equal(match.candidates.length, 2);
  });

  it("asks for a pick when nothing matches", () => {
    const match = choosePromoteLeadMatch({
      callId: "call-1",
      phone: "+15125550100",
      leads: [lead({ id: "a", name: "Someone else", phone: "+15125550999" })],
    });
    assert.equal(match.kind, "choose");
    if (match.kind === "choose") assert.equal(match.candidates.length, 0);
  });
});
