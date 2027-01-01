import "./fonts.css";
import "./style.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { keepFresh } from "./fresh";
import { start } from "./hub";
import { keepCurrent } from "./query";
import { applyTheme } from "./theme";

applyTheme();
keepCurrent();
start();
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
keepFresh();
