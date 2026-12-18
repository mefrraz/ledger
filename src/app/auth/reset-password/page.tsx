import { isLocalMode } from "@/lib/config";
import ResetPasswordLocalForm from "./ResetPasswordLocalForm";
import ResetPasswordCloudForm from "./ResetPasswordCloudForm";

export const dynamic = "force-dynamic";

export default function ResetPasswordPage() {
  return isLocalMode() ? <ResetPasswordLocalForm /> : <ResetPasswordCloudForm />;
}
