import { Layers3 } from "lucide-react";
import { type FormEvent, type ReactElement, useState } from "react";
import { hostNonModalFloatingForm } from "@/components/host-non-modal-floating-form";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NonModalFormDialog as Dialog } from "@/components/ui/non-modal-form-dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { useInitiatives } from "@/hooks/use-initiatives";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

function InitiativeManagerDialogForm({ isOpen, onCancel }: { isOpen: boolean; onCancel: () => void }): ReactElement {
	const model = useInitiatives({ enabled: isOpen });
	const [editingInitiativeId, setEditingInitiativeId] = useState<string | null>(null);
	const [creationInitiativeId, setCreationInitiativeId] = useState(createRandomUuidV4WithInsecureContextFallback);
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [isSaving, setIsSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const resetForm = () => {
		setEditingInitiativeId(null);
		setCreationInitiativeId(createRandomUuidV4WithInsecureContextFallback());
		setTitle("");
		setDescription("");
	};
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!title.trim() || isSaving) return;
		setIsSaving(true);
		setError(null);
		try {
			if (editingInitiativeId) {
				await model.updateInitiative({
					initiativeId: editingInitiativeId,
					title,
					description: description || null,
				});
			} else {
				await model.createInitiative({
					initiativeId: creationInitiativeId,
					title,
					description: description || null,
				});
			}
			resetForm();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setIsSaving(false);
		}
	};
	return (
		<Dialog open={isOpen} onOpenChange={(open) => !open && onCancel()} contentClassName="max-w-2xl">
			<DialogHeader title="Initiatives" icon={<Layers3 size={14} />} />
			<DialogBody className="flex flex-col gap-4">
				<form
					onSubmit={(event) => void submit(event)}
					className="flex flex-col gap-2 rounded-md border border-border p-3"
				>
					<strong className="text-sm text-text-primary">
						{editingInitiativeId ? "Edit initiative" : "Create initiative"}
					</strong>
					<label className="flex flex-col gap-1 text-xs text-text-secondary">
						Title
						<input
							value={title}
							onChange={(event) => setTitle(event.currentTarget.value)}
							maxLength={120}
							required
							className="rounded-md border border-border-bright bg-surface-2 px-2 py-1.5 text-sm text-text-primary focus:border-border-focus focus:outline-none"
						/>
					</label>
					<label className="flex flex-col gap-1 text-xs text-text-secondary">
						Desired outcome (optional)
						<textarea
							value={description}
							onChange={(event) => setDescription(event.currentTarget.value)}
							maxLength={4000}
							rows={3}
							className="resize-none rounded-md border border-border-bright bg-surface-2 px-2 py-1.5 text-sm text-text-primary focus:border-border-focus focus:outline-none"
						/>
					</label>
					{error ? (
						<p role="alert" className="text-sm text-status-red">
							{error}
						</p>
					) : null}
					<div className="flex gap-2">
						<Button type="submit" variant="primary" disabled={isSaving || !title.trim()}>
							{editingInitiativeId ? "Save" : "Create"}
						</Button>
						{editingInitiativeId ? (
							<Button type="button" disabled={isSaving} onClick={resetForm}>
								Cancel edit
							</Button>
						) : null}
					</div>
				</form>
				{model.error ? (
					<p role="alert" className="text-sm text-status-red">
						{model.error}
					</p>
				) : null}
				<div className="flex flex-col gap-2">
					{model.initiatives.map((initiative) => (
						<div key={initiative.initiativeId} className="rounded-md border border-border p-3">
							<div className="flex items-center gap-2">
								<strong className="min-w-0 flex-1 truncate text-sm text-text-primary">
									{initiative.title}
								</strong>
								{initiative.archivedAt !== null ? (
									<span className="text-xs text-text-tertiary">Archived</span>
								) : null}
								<Button
									size="xs"
									disabled={isSaving}
									onClick={() => {
										setEditingInitiativeId(initiative.initiativeId);
										setTitle(initiative.title);
										setDescription(initiative.description ?? "");
									}}
								>
									Edit
								</Button>
								<Button
									size="xs"
									disabled={isSaving}
									onClick={() => {
										setIsSaving(true);
										setError(null);
										void model
											.setInitiativeArchived({
												initiativeId: initiative.initiativeId,
												isArchived: initiative.archivedAt === null,
											})
											.catch((failure: unknown) =>
												setError(failure instanceof Error ? failure.message : String(failure)),
											)
											.finally(() => setIsSaving(false));
									}}
								>
									{initiative.archivedAt === null ? "Archive" : "Restore"}
								</Button>
							</div>
							{initiative.description ? (
								<p className="mb-0 mt-1 whitespace-pre-wrap text-xs text-text-secondary">
									{initiative.description}
								</p>
							) : null}
						</div>
					))}
					{!model.isLoading && model.initiatives.length === 0 ? (
						<p className="text-sm text-text-secondary">No initiatives yet.</p>
					) : null}
				</div>
			</DialogBody>
			<DialogFooter>
				<Button disabled={isSaving} onClick={onCancel}>
					Close
				</Button>
			</DialogFooter>
		</Dialog>
	);
}

const HostedInitiativeManagerDialog = hostNonModalFloatingForm(InitiativeManagerDialogForm, {
	formKind: "InitiativeManagerDialog",
	openingRequestIdentity: (props) => props.isOpen,
	isOpen: (props) => props.isOpen,
	instanceIdentity: () => "initiative-manager",
	ownership: () => ({ displayLabel: "Initiatives" }),
	withClose: (props, close) => ({ ...props, onCancel: close }),
	onClosed: (props) => props.onCancel(),
});

export function InitiativeManagerDialog(): ReactElement {
	const [isOpen, setIsOpen] = useState(false);
	return (
		<>
			<Tooltip content="Manage initiatives" side="top">
				<button
					type="button"
					onClick={() => setIsOpen(true)}
					aria-label="Manage initiatives"
					className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border-bright bg-surface-2 text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
				>
					<Layers3 size={12} />
				</button>
			</Tooltip>
			<HostedInitiativeManagerDialog isOpen={isOpen} onCancel={() => setIsOpen(false)} />
		</>
	);
}
