import type { ProviderId } from '../auth/store.js';
/** One member of an explicitly configured tier. */
export interface PoolMemberRef {
    provider: ProviderId;
    /** Account key; omitted in configured members to mean "the default account". */
    account?: string;
    model: string;
}
/** A member with its account resolved (no config indirection left). */
export type ConcretePoolMember = PoolMemberRef & {
    account: string;
};
