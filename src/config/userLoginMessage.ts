/**
 * The message a user's wallet signs to log in to the API: the one the clients
 * sign. Required, with no default, so every deployment sets it explicitly.
 */
export function getUserLoginMessage(): string {
  const message = process.env.USER_LOGIN_MESSAGE;

  if (!message) {
    throw new Error("USER_LOGIN_MESSAGE is required: the message users sign to log in to the API.");
  }

  return message;
}
