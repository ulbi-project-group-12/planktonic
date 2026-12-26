import { createContext, use } from 'react';

/**
 * True while the gate hides the admin content without removing it. A window drawn through a
 * portal is outside that content, so it has to hide itself; what was typed into it stays.
 */
export const AdminHiddenContext = createContext(false);

export const useAdminHidden = () => use(AdminHiddenContext);
