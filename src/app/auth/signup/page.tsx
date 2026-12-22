import { isLocalMode } from "@/lib/config";
import SignupLocalForm from "./SignupLocalForm";
import SignupCloudForm from "./SignupCloudForm";

export const dynamic = "force-dynamic";

export default function SignupPage() {
  return isLocalMode() ? <SignupLocalForm /> : <SignupCloudForm />;
}
