// Confirmation overlay for merging the current PR. When every requirement
// passes it adds the PR to the merge queue; otherwise it turns on GitHub's
// "Merge when ready" (auto-merge) so the PR lands once it's ready. Either way
// it kicks off a merge to the base branch, so it always requires a confirm.

import { createSignal, For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTheme } from "@/hooks/useTheme";
import { useGithub } from "../context/github";
import { useToast } from "../context/toast";
import {
  MergeMode,
  mergeMode,
  mergeModeLabel,
  mergeResultMessage,
} from "../github/merge";
import { Modal } from "./modal/modal";
import { ModalHeader } from "./modal/modal-header";
import { ModalCommands } from "@andycmaj/opentui-app";

interface MergeConfirmModalProps {
  onClose: () => void;
}

export function MergeConfirmModal(props: MergeConfirmModalProps) {
  const theme = useTheme();
  const { state, merging, mergePr } = useGithub();
  const { showToast } = useToast();

  // Fixed when the modal opens so a poll landing mid-confirm can't switch the
  // action out from under what the owner is reading.
  const mode = mergeMode(state.pr, state.mergeBlockers);
  const whenReady = mode === MergeMode.WhenReady;
  const pending = () =>
    state.mergeBlockers.filter((b) => !b.satisfied).map((b) => b.description);

  const [error, setError] = createSignal<string | null>(null);

  async function confirm() {
    if (merging() || !mode) return;
    setError(null);
    try {
      await mergePr(mode);
      showToast(mergeResultMessage(mode));
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const title = whenReady ? "Merge when ready" : "Add to merge queue";

  return (
    <Modal
      size="md"
      onClose={props.onClose}
      bindings={[
        { key: "return", cmd: ModalCommands.MODAL_SELECT, desc: "confirm" },
        { key: "y", cmd: ModalCommands.MODAL_SELECT, desc: "confirm" },
      ]}
      commands={{ [ModalCommands.MODAL_SELECT]: () => void confirm() }}
    >
      <ModalHeader title={title} hint="enter/y confirm · esc cancel" />

      <box
        flexDirection="column"
        paddingLeft={2}
        paddingRight={2}
        paddingBottom={1}
      >
        <Show when={state.pr}>
          <text fg={theme.text}>
            #{state.pr!.number} {state.pr!.title}
          </text>
          <text fg={theme.textMuted}>
            {state.pr!.headRef} → {state.pr!.baseRef}
          </text>
        </Show>

        <Show when={whenReady}>
          <box flexDirection="column" paddingTop={1}>
            <text fg={theme.warning} wrapMode="word">
              Not mergeable yet — auto-merge will land it once these pass:
            </text>
            <For each={pending()}>
              {(desc) => (
                <text fg={theme.textMuted} wrapMode="word">
                  · {desc}
                </text>
              )}
            </For>
          </box>
        </Show>

        <box paddingTop={1}>
          <Show
            when={mode}
            fallback={
              <text fg={theme.textMuted}>Nothing to do for this PR.</text>
            }
          >
            {(m) => (
              <Show
                when={!merging()}
                fallback={
                  <text fg={theme.warning}>
                    {whenReady
                      ? "Enabling auto-merge…"
                      : "Adding to merge queue…"}
                  </text>
                }
              >
                <text fg={theme.success} attributes={TextAttributes.BOLD}>
                  {capitalize(mergeModeLabel(m()))}? (enter/y)
                </text>
              </Show>
            )}
          </Show>
        </box>

        <Show when={error()}>
          <box paddingTop={1}>
            <text fg={theme.error} wrapMode="word">
              {error()}
            </text>
          </box>
        </Show>
      </box>
    </Modal>
  );
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
