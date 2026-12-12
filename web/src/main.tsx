import "@fontsource/public-sans/400.css";
import "@fontsource/public-sans/500.css";
import "@fontsource/public-sans/600.css";
import "@fontsource/public-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { SignInGate } from "./SignIn";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SignInGate>{(signOut) => <App {...(signOut ? { signOut } : {})} />}</SignInGate>
  </StrictMode>,
);
