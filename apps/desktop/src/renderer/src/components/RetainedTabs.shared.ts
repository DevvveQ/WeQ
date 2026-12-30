import { createContext, useContext } from 'react';

export const TabActivityContext = createContext(true);
export const TabKeepMountedContext = createContext(false);
export const useTabActive = () => useContext(TabActivityContext);
export const useTabKeepMounted = () => useContext(TabKeepMountedContext);
