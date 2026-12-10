export {
  type WorkerServiceError,
  type WorkerSetupReport,
  type WorkerAddResponse,
  type WorkerRemoveResponse,
  type WorkerAddRequest,
  type WorkerRemoveRequest,
  type WorkerCancelRequest,
  type SeatCleanliness,
  type GeneratedSeatResidue,
  type WorkerSetupDeps,
} from "./registry-setup/shared.js";
export {
  resolveWorkerBase,
  inspectGeneratedSeatResidue,
  inspectSeatCleanliness,
  restoreGeneratedSeatDirt,
} from "./registry-setup/worktree-state.js";
export {
  type RunSetupOptions,
  type InstallCommand,
  installCommandForSeat,
  runSetup,
  seedOpencodeConfig,
} from "./registry-setup/prepare.js";
export {
  validateAdoptedWorktree,
  prepareWorkerWorktree,
  type SeatWorktreeRemoval,
  removeSeatWorktree,
  seatRemovalFailureMessage,
  numbersTakenOnDisk,
} from "./registry-setup/worktree.js";
export { cancelWorkerSetup, addWorker } from "./registry-setup/add-worker.js";
export { removeWorker } from "./registry-setup/remove-worker.js";
