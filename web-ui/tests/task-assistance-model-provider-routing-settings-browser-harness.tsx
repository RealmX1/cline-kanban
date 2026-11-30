import { useState } from "react";
import { createRoot } from "react-dom/client";
import { NotificationIntelligenceSettingsSection } from "../src/components/notification-intelligence-settings";
import { Button } from "../src/components/ui/button";
import { useNotificationIntelligenceSettingsDraft } from "../src/hooks/use-notification-intelligence-settings-draft";
import "../src/styles/globals.css";

function Harness() {
	const [open, setOpen] = useState(true);
	const draft = useNotificationIntelligenceSettingsDraft(open);
	return (
		<main className="min-h-dvh bg-surface-0 p-4 text-text-primary">
			<Button onClick={() => setOpen(true)}>打开 AI 与播报</Button>
			{open && (
				<div className="mx-auto max-w-3xl space-y-4">
					<NotificationIntelligenceSettingsSection draft={draft} disabled={false} />
					<Button disabled={!draft.hasUnsavedChanges} onClick={() => void draft.save().then(() => setOpen(false))}>
						保存设置
					</Button>
					<Button onClick={() => setOpen(false)}>取消修改</Button>
				</div>
			)}
		</main>
	);
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
