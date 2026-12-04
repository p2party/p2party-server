export const PROTOTYPE_ROUTE_PREFIX: string;
export const PROTOTYPE_STORE_PROTOCOL: string;
export const PROTOTYPE_DESCRIPTOR_PATH: string;
export interface StoreWindow {
  window: bigint;
  allocations: Map<number, unknown>;
  slots: Map<string, { objectHash: Uint8Array; object: Uint8Array }>;
  finalized: null | {
    checkpoint: { descriptorHash: Uint8Array; chainStartIngressWindow: bigint };
  };
}
export interface Witness {
  version: 1;
  witnessedStoreId: Uint8Array;
  deliveryProfileHash: Uint8Array;
  ingressWindow: bigint;
  checkpointHash: Uint8Array;
}
export interface WitnessBounds {
  maxRecordsPerWindow: number;
  quotaKey32: Uint8Array | null;
  maxRecordsPerQuotaKey: number;
}
export interface Responses {
  window: bigint;
  descriptorHash: Uint8Array;
  checkpoint: Uint8Array;
  chunks: readonly {
    sizeClass: number;
    chunkIndex: bigint;
    body: Uint8Array;
  }[];
}
export interface Persistence {
  loadWindow(win: bigint): Promise<StoreWindow | null>;
  saveWindow(window: StoreWindow, addedSlot?: string): Promise<void>;
  lastFinalizedWindow(): Promise<bigint | null>;
  loadWitnessRecords(win: bigint): Promise<Witness[]>;
  addWitnessRecord(
    record: Witness,
    bounds: WitnessBounds,
  ): Promise<"added" | "present" | "window-full" | "quota-full">;
  deleteWindowsBefore(win: bigint, limit: number): Promise<number>;
  deleteWitnessRecordsBefore(win: bigint, limit: number): Promise<number>;
  saveFinalizedResponses(responses: Responses): Promise<void>;
  loadChunkResponse(
    win: bigint,
    sizeClass: number,
    index: bigint,
  ): Promise<Uint8Array | null>;
  loadCheckpointResponse(
    win: bigint,
    hash: Uint8Array,
  ): Promise<Uint8Array | null>;
}
export function decodePublicCheckpoint(bytes: Uint8Array): {
  version: number;
  descriptorHash: Uint8Array;
  deliveryProfileHash: Uint8Array;
  ingressWindow: bigint;
  chainStartIngressWindow: bigint;
};
export function decodeCapturedDescriptor(bytes: Uint8Array): {
  descriptor: {
    storeIdentityEd25519Key: Uint8Array;
    descriptorSignature: Uint8Array;
    checkpointChainStarts: {
      deliveryProfileHash: Uint8Array;
      chainStartIngressWindow: bigint;
    }[];
  };
  routes: { descriptorHash: Uint8Array; opaqueLocator: Uint8Array }[];
};
export function encodeWindow(state: StoreWindow): Uint8Array;
export function decodeWindow(bytes: Uint8Array): StoreWindow;
export function encodeWitness(witness: Witness): Uint8Array;
export function decodeWitness(bytes: Uint8Array): Witness;
export function prepareStore(
  profileName: string,
  windowMs: number,
): Promise<{
  profileHash: string;
  create(options: {
    seed: Uint8Array;
    origin: string;
    chainStart: bigint;
    retentionWindows?: number;
    persistence: Persistence;
    nowMs: () => bigint;
  }): Promise<{
    descriptorHash: Buffer;
    publicKey: Buffer;
    retentionWindows: number;
    signTransition(checkpoint: Uint8Array): Promise<Buffer>;
    verifyTransition(
      statement: Uint8Array,
      checkpoint: Uint8Array,
    ): Promise<boolean>;
    fetch: (request: Request) => Promise<Response>;
    finalize: () => Promise<readonly bigint[]>;
    sweep: () => Promise<unknown>;
    finalizeMs: number;
    sweepMs: number;
  }>;
}>;
