import "../styles/globals.css";
import { createRoot } from "react-dom/client";
import { ConversationPanel } from "./conversation-panel";

const root = document.getElementById("root");
if (root) createRoot(root).render(<ConversationPanel />);
