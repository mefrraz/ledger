import { isLocalMode } from "@/lib/config";
import SetPasswordLocalForm from "./SetPasswordLocalForm";
import SetPasswordCloudForm from "./SetPasswordCloudForm";

export const dynamic = "force-dynamic";

export default function SetPasswordPage() {
  return isLocalMode() ? <SetPasswordLocalForm /> : <SetPasswordCloudForm />;
}
