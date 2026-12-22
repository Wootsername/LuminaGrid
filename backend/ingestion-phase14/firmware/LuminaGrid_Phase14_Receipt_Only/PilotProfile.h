#pragma once
#include "ReceiptProbeCore.h"

// Nonsecret profile only. Real configuration and board provisioning are
// separate authorization steps. An empty profile never starts the modem.
namespace pilot {
inline lg8::Endpoint endpoint() {
  lg8::Endpoint configuration;
  return configuration;
}
inline lg14::Identity identity() { return { "", "", "" }; }
// Approve any use of a pending receipt operation independently. This default
// accepts only an empty journal and never resubmits after a reboot.
inline bool allowPendingReceiptQuery() { return false; }
}
