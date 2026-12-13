// Exit reasons shared by the CPU dispatcher and optional compiled blocks.
export const EXIT_BUDGET     = 0; // executed === maxSteps
export const EXIT_RIP        = 1; // exited block/region to target RIP (cache miss / unlinked / indirect)
export const EXIT_SLOW_OP    = 2; // unsupported op, TLB miss, MMIO/VGA, or SMC code-page write (execute 1 op in JS)
export const EXIT_UNLINKED_T = 3; // taken branch edge not yet linked in DecodeCache
export const EXIT_UNLINKED_F = 4; // fallthrough branch edge not yet linked in DecodeCache
export const EXIT_INDIRECT   = 5; // indirect JMP_R64 / RET target not in compiled region
