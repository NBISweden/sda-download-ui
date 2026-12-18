// Rendered inside a page's `.row`, hence the column wrapper.
export function LoginRequiredMessage() {
  return (
    <div className="col-12 d-flex justify-content-center py-5">
      <div className="signin-content text-center">
        <p className="fs-4">Sign in to continue</p>
        <p className="mt-4">
          Your session has expired or you are not signed in. Use{" "}
          <strong>Login</strong> at the top of the page to sign in again.
        </p>
      </div>
    </div>
  );
}
